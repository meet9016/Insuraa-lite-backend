/**
 * Extraction worker: runs policy-extraction jobs in the background (separate from the Atlas
 * provisioning worker). It runs in every API instance, whatever RUN_JOBS says, because the uploaded
 * file sits on the disk of the instance that received it.
 *
 * Claiming: an atomic findOneAndUpdate takes one due job WHOSE FILE THIS INSTANCE HOLDS
 * (storage.nodeId = this store's nodeId) and sets a lease (renewed while it runs). Another instance
 * can never claim a job whose file it can't reach. One job at a time per instance.
 *
 * Steps (each saved as `stage`; cancellation and the job deadline are checked between steps):
 *   CHECKING_PDF    the file exists and its SHA-256 matches the upload (or the saved 12-page copy)
 *   LIMITING_PAGES  a NEW PDF with only pages 1..PDF_MAX_PAGES, independently re-checked (worker
 *                   thread, hard timeout). The full original is kept aside as the policy DOCUMENT
 *                   (storage.documentKey) for attaching to the saved policy; it is never read for the AI.
 *   READING_TEXT    text of each page of the limited copy (worker thread)
 *   AI_READING      the text, or for scanned/image pages ONLY the verified limited copy, to the AI
 *   VALIDATING      the reply checked against the schema (missing -> null, never guessed)
 *   SAVING_DRAFT    the result (agency database) and the PDF (agency document store) are stored;
 *                   only then is the job COMPLETED and its credit settled
 *
 * Recovery after a restart: a job whose lease expired is claimed again (at most maxAttempts = 2 in
 * all) and continues ONLY from a file that still exists with the right SHA-256: the original
 * (state ORIGINAL) or the 12-page copy (state LIMITED). Otherwise it fails with FILE_UNAVAILABLE /
 * FILE_INTEGRITY_FAILED and is refunded. A job is never restarted from a deleted file.
 * Sweeps: jobs past their deadline (any instance) fail with JOB_TIMEOUT and are refunded; refunds
 * interrupted by a crash are finished; this instance's files no job needs are deleted. The file of a
 * failed reading that can be retried is kept while the failure is listed.
 * Logs: job ids and codes only, never file names, text or extracted values.
 */
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../config/env.js';
import { describeError } from '../config/redact.js';
import { ExtractionJob, IExtractionJob, ACTIVE_EXTRACTION_STATUSES, ExtractionStage } from '../modules/platform/extractions/extractionJob.model.js';
import * as ExtractionService from '../modules/platform/extractions/extraction.service.js';
import { setExtractionNudge } from '../modules/platform/extractions/extraction.service.js';
import { refundJob } from '../modules/platform/extractions/credits.js';
import { failureFor } from '../modules/platform/extractions/errors.js';
import { getTempFileStore } from '../modules/platform/extractions/storage/localDiskStore.js';
import { TempFileStore } from '../modules/platform/extractions/storage/tempFileStore.js';
import { limitPages, readText, PdfError } from '../modules/platform/extractions/pdf/pdfThread.js';
import { buildPrompt } from '../modules/platform/extractions/ai/prompts.js';
import { readPolicyWithAi, AiError } from '../modules/platform/extractions/ai/openaiClient.js';
import { validateResult, InvalidAiResponse } from '../modules/platform/extractions/ai/validateResult.js';

const PDF_STEP_TIMEOUT_MS = 120_000;
const SWEEP_EVERY_MS = 60_000;
const INCOMING_MAX_AGE_MS = 30 * 60_000;

class Cancelled extends Error {}
class LeaseLost extends Error {}
class Failure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

export class ExtractionWorker {
  readonly id: string;
  private timer?: NodeJS.Timeout;
  private sweeper?: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(
    private readonly store: TempFileStore = getTempFileStore(),
    private readonly leaseMs = 60_000,
    /** PDFs read at the same time by this server (EXTRACTION_CONCURRENCY). */
    private readonly concurrency = env.EXTRACTION_CONCURRENCY
  ) {
    this.id = `${store.nodeId}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`.slice(0, 128);
  }

  async start(): Promise<void> {
    await this.sweepLocal().catch((error) => console.error(`Extraction file sweep failed: ${describeError(error)}`));
    setExtractionNudge(() => this.nudge());
    this.timer = setInterval(() => this.nudge(), 2000);
    this.timer.unref();
    this.sweeper = setInterval(() => void this.sweepLocal().catch(() => undefined), SWEEP_EVERY_MS);
    this.sweeper.unref();
    this.nudge();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.sweeper) clearInterval(this.sweeper);
    setExtractionNudge(() => undefined);
    await this.running;
  }

  nudge(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.tick()
      .then(() => undefined)
      .catch((error) => console.error(`Extraction worker tick failed: ${describeError(error)}`))
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.nudge();
        }
      });
  }

  /** Atomically takes one due job of THIS instance (new, or one whose lease expired). */
  async claim(): Promise<IExtractionJob | null> {
    const now = new Date();
    return ExtractionJob.findOneAndUpdate(
      {
        environment: env.APP_ENV,
        'storage.nodeId': this.store.nodeId,
        status: { $in: ACTIVE_EXTRACTION_STATUSES },
        deadlineAt: { $gt: now },
        $or: [{ 'lease.expiresAt': null }, { 'lease.expiresAt': { $lte: now } }],
      },
      { $set: { status: 'PROCESSING', 'lease.owner': this.id, 'lease.expiresAt': new Date(now.getTime() + this.leaseMs) }, $inc: { attempts: 1 } },
      { sort: { createdAt: 1 }, returnDocument: 'after' }
    ).lean() as Promise<IExtractionJob | null>;
  }

  /** Takes due jobs with up to `concurrency` running at once (each claim is atomic), until none is left. */
  async tick(): Promise<number> {
    await this.sweepDeadlines();
    let processed = 0;
    const lane = async () => {
      while (!this.stopped) {
        const job = await this.claim();
        if (!job) return;
        await this.process(job);
        processed++;
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.concurrency) }, lane));
    return processed;
  }

  /** Any instance: active jobs past their deadline nobody is running; expired results are blanked. */
  async sweepDeadlines(now = new Date()): Promise<number> {
    let failed = 0;
    const due = await ExtractionJob.find({ environment: env.APP_ENV, status: { $in: ACTIVE_EXTRACTION_STATUSES }, deadlineAt: { $lte: now }, $or: [{ 'lease.expiresAt': null }, { 'lease.expiresAt': { $lte: now } }] })
      .select('_id storage')
      .limit(100)
      .lean();
    for (const job of due) {
      const f = failureFor('JOB_TIMEOUT');
      if (await ExtractionService.finish(job._id, 'FAILED', { code: 'JOB_TIMEOUT', message: f.message }, { refund: true })) {
        failed++;
        console.warn(`⚠️ Extraction job ${job._id.toString()} timed out`);
        await this.settleFiles(job._id);
      }
    }
    // A refund the server could not finish (it stopped right after the job ended).
    const owed = await ExtractionJob.find({ environment: env.APP_ENV, status: { $in: ['FAILED', 'CANCELLED'] }, 'credit.refundDue': true, 'credit.refundedAt': null }).select('_id error').limit(50).lean();
    for (const job of owed) await refundJob(job._id, job.error?.code ?? 'REFUND').catch(() => undefined);
    // Expired results: blanked; their kept document is deleted by the owning instance's sweepLocal().
    await ExtractionJob.updateMany({ environment: env.APP_ENV, status: 'COMPLETED', resultExpiresAt: { $lte: now }, result: { $ne: null } }, { $set: { result: null } });
    return failed;
  }

  /**
   * This instance: deletes stored files that belong to no active job (also leftovers of a crash),
   * except the documents of completed, not yet saved, not expired results.
   */
  async sweepLocal(): Promise<number> {
    const active = await ExtractionJob.find({ 'storage.nodeId': this.store.nodeId, status: { $in: ACTIVE_EXTRACTION_STATUSES } }).select('storage').lean();
    const pending = await ExtractionJob.find({
      'storage.nodeId': this.store.nodeId,
      'storage.documentKey': { $ne: null },
      $or: [{ status: 'FAILED' }, { status: 'COMPLETED', savedPolicyId: null, $or: [{ resultExpiresAt: null }, { resultExpiresAt: { $gt: new Date() } }] }],
    })
      .select('storage')
      .lean();
    const keep = new Set<string>();
    for (const j of active) {
      if (j.storage.originalKey) keep.add(j.storage.originalKey);
      if (j.storage.limitedKey) keep.add(j.storage.limitedKey);
      if (j.storage.documentKey) keep.add(j.storage.documentKey);
    }
    for (const j of pending) keep.add(j.storage.documentKey!);
    return this.store.sweep(keep, INCOMING_MAX_AGE_MS);
  }

  /**
   * A job has ended: its temporary files go, except the uploaded PDF of a failure that can be
   * retried. (A successful result's PDF is already in the agency's document store.)
   */
  private async settleFiles(jobId: Types.ObjectId) {
    const done = await ExtractionJob.findById(jobId).select('storage status error').lean();
    if (!done) return;
    const uploaded = done.storage.documentKey ?? done.storage.originalKey ?? null;
    const keep = done.status === 'FAILED' && done.error && failureFor(done.error.code).retryable ? uploaded : null;
    if (this.store.canAccess(done.storage.nodeId)) {
      for (const key of [done.storage.originalKey, done.storage.limitedKey, done.storage.documentKey]) {
        if (key && key !== keep) await this.store.remove(key).catch(() => undefined);
      }
    }
    await ExtractionJob.updateOne({ _id: jobId }, { $set: { 'storage.state': 'DELETED', 'storage.originalKey': null, 'storage.limitedKey': null, 'storage.documentKey': keep } });
  }

  async process(claimed: IExtractionJob): Promise<void> {
    const jobId = claimed._id as Types.ObjectId;
    if (claimed.attempts > claimed.maxAttempts) {
      if (await this.fail(jobId, 'JOB_RECOVERY_LIMIT')) await this.settleFiles(jobId);
      return;
    }
    const abort = new AbortController();
    const unwatch = ExtractionService.watchStop(jobId, () => abort.abort());
    let lost = false;
    const renew = setInterval(() => {
      // Renews the lease, and stops a running AI call at once when the user cancels.
      void ExtractionJob.findOneAndUpdate({ _id: jobId, 'lease.owner': this.id }, { $set: { 'lease.expiresAt': new Date(Date.now() + this.leaseMs) } }, { projection: { cancelRequestedAt: 1 } })
        .lean()
        .then((r) => {
          if (!r) lost = true;
          if (!r || r.cancelRequestedAt) abort.abort();
        })
        .catch(() => undefined);
    }, Math.max(1000, Math.floor(this.leaseMs / 3)));
    renew.unref();

    let job = claimed;
    const remaining = () => job.deadlineAt.getTime() - Date.now();
    const check = async () => {
      if (lost) throw new LeaseLost();
      const fresh = await ExtractionJob.findById(jobId).select('cancelRequestedAt status lease').lean();
      if (!fresh || fresh.lease.owner !== this.id) throw new LeaseLost();
      if (fresh.cancelRequestedAt) throw new Cancelled();
      if (remaining() <= 0) throw new Failure('JOB_TIMEOUT');
    };
    const stage = async (next: ExtractionStage, set: Record<string, unknown> = {}) => {
      await check();
      await ExtractionJob.updateOne({ _id: jobId, 'lease.owner': this.id }, { $set: { stage: next, ...set } });
    };
    const stepTimeout = () => Math.max(1000, Math.min(PDF_STEP_TIMEOUT_MS, remaining()));

    let terminal = false;
    try {
      if (!job.startedAt) await ExtractionJob.updateOne({ _id: jobId }, { $set: { startedAt: new Date() } });
      await stage('CHECKING_PDF');
      // Continue only from a file that still exists and is exactly what was uploaded / produced.
      if (job.storage.state === 'ORIGINAL') {
        const key = job.storage.originalKey;
        const sha = key ? await this.store.sha256(key) : null;
        if (!sha) throw new Failure('FILE_UNAVAILABLE');
        if (sha !== job.file.sha256) throw new Failure('FILE_INTEGRITY_FAILED');
        const limitedKey = job.storage.limitedKey ?? this.store.newKey();
        await stage('LIMITING_PAGES', { 'storage.limitedKey': limitedKey });
        const limited = await limitPages(this.store.pathOf(key!), this.store.pathOf(limitedKey), env.PDF_MAX_PAGES, stepTimeout());
        if (limited.processedPages > env.PDF_MAX_PAGES) throw new Failure('PDF_LIMIT_FAILED');
        // From here on the AI path uses only the 12-page copy. The full original is kept, untouched,
        // as the document to attach when the user saves the policy (deleted if the job fails).
        await ExtractionJob.updateOne(
          { _id: jobId, 'lease.owner': this.id },
          { $set: { 'storage.state': 'LIMITED', 'storage.limitedSha256': limited.limitedSha256, 'storage.originalKey': null, 'storage.documentKey': key, 'pages.original': limited.originalPages, 'pages.processed': limited.processedPages } }
        );
      } else if (job.storage.state === 'LIMITED') {
        const key = job.storage.limitedKey;
        const sha = key ? await this.store.sha256(key) : null;
        if (!sha) throw new Failure('FILE_UNAVAILABLE');
        if (sha !== job.storage.limitedSha256) throw new Failure('FILE_INTEGRITY_FAILED');
      } else {
        throw new Failure('FILE_UNAVAILABLE');
      }
      job = (await ExtractionJob.findById(jobId).lean()) as IExtractionJob;
      const processed = job.pages.processed!;
      const original = job.pages.original!;
      const limitedKey = job.storage.limitedKey!;

      await stage('READING_TEXT');
      const text = await readText(this.store.pathOf(limitedKey), env.PDF_MAX_PAGES, stepTimeout());
      if (text.numPages !== processed || text.numPages > env.PDF_MAX_PAGES) throw new Failure('PDF_LIMIT_FAILED');
      const totalChars = text.pages.reduce((n, p) => n + p.chars, 0);
      const blankPages = text.pages.filter((p) => p.chars < 20).map((p) => p.page);
      const vision = totalChars < 50 || blankPages.length / Math.max(1, text.numPages) >= 0.25;

      const warnings: string[] = [];
      if (original > processed) warnings.push(`Only the first ${processed} of ${original} pages were read; pages ${processed + 1}–${original} were not sent to the AI.`);
      if (vision) warnings.push(blankPages.length === text.numPages ? 'No text layer was found (scanned PDF): the AI read the page images of the first pages.' : `Pages ${blankPages.join(', ')} had no readable text: the AI read the page images of the first pages.`);

      await stage('AI_READING', { method: vision ? 'ai-vision' : 'text' });
      const prompt = buildPrompt({ pages: vision ? null : text.pages.map(({ page, text: t }) => ({ page, text: t })), processedPages: processed, originalPages: original });
      // Always the standard model (OPENAI_MODEL), for text and scanned PDFs alike.
      const model = env.OPENAI_MODEL;
      const pdf = vision ? { bytes: await this.store.read(limitedKey), sha256: job.storage.limitedSha256! } : null;

      let validated = null;
      let invalidRetries = 0;
      for (let attempt = 0; ; attempt++) {
        await check();
        try {
          const raw = await readPolicyWithAi({ prompt, model, pdf, signal: abort.signal, timeoutMs: Math.max(1000, Math.min(env.OPENAI_REQUEST_TIMEOUT_MS, remaining())) });
          await stage('VALIDATING');
          validated = validateResult(raw, processed);
          break;
        } catch (error) {
          if (lost) throw new LeaseLost();
          if (error instanceof InvalidAiResponse || (error instanceof AiError && error.code === 'AI_INVALID_RESPONSE')) {
            if (invalidRetries++ < 1) continue;
            throw new Failure('AI_INVALID_RESPONSE');
          }
          if (error instanceof AiError && error.code === 'AI_ABORTED') {
            await check();
            throw new Failure('AI_UNAVAILABLE');
          }
          if (error instanceof AiError && error.retryable && attempt < 2) {
            await sleep(500 * 2 ** attempt, abort.signal);
            continue;
          }
          throw error;
        }
      }
      const result = { ...validated.result, warnings: [...warnings, ...validated.result.warnings] };
      // The result is stored for the agency BEFORE the job is reported ready and its credit settled.
      await stage('SAVING_DRAFT');
      const fresh = (await ExtractionJob.findById(jobId).select('storage').lean())!;
      const documentKey = fresh.storage.documentKey;
      let stored: boolean;
      try {
        stored = await ExtractionService.persistDraft(jobId, this.id, { result, insuranceType: validated.insuranceType }, documentKey && (await this.store.exists(documentKey)) ? this.store.pathOf(documentKey) : null);
      } catch (error) {
        console.error(`Extraction job ${jobId.toString()}: draft not stored: ${describeError(error).slice(0, 200)}`);
        throw new Failure('DRAFT_SAVE_FAILED');
      }
      if (!stored) throw new LeaseLost();
      terminal = await ExtractionService.finish(jobId, 'COMPLETED', null, { set: { insuranceType: validated.insuranceType }, leaseOwner: this.id });
      if (!terminal) await ExtractionService.discardUnusedDraft(jobId);
    } catch (error) {
      if (error instanceof LeaseLost) {
        // Cancelled while running: this run cleans up. Otherwise another run owns the job and its files.
        const now = await ExtractionJob.findById(jobId).select('status').lean();
        if (now?.status === 'CANCELLED') {
          await this.settleFiles(jobId).catch(() => undefined);
          await ExtractionService.discardUnusedDraft(jobId).catch(() => undefined);
        }
        return;
      }
      if (error instanceof Cancelled) {
        terminal = await ExtractionService.finish(jobId, 'CANCELLED', { code: 'CANCELLED', message: 'Cancelled. Your credit was refunded.' }, { leaseOwner: this.id, refund: true, refundReason: 'CANCELLED_DURING_PROCESSING' });
      } else {
        const code = error instanceof Failure || error instanceof PdfError || error instanceof AiError ? error.code : 'INTERNAL_ERROR';
        if (code === 'INTERNAL_ERROR') console.error(`Extraction job ${jobId.toString()} failed unexpectedly: ${describeError(error).slice(0, 200)}`);
        else console.warn(`⚠️ Extraction job ${jobId.toString()} failed: ${code}${error instanceof AiError && error.detail ? ` (${error.detail})` : ''}`);
        terminal = await this.fail(jobId, code);
      }
    } finally {
      unwatch();
      clearInterval(renew);
      if (terminal) {
        await this.settleFiles(jobId).catch(() => undefined);
        await ExtractionService.discardUnusedDraft(jobId).catch(() => undefined);
      }
    }
  }

  private fail(jobId: Types.ObjectId, code: string) {
    const f = failureFor(code);
    return ExtractionService.finish(jobId, 'FAILED', { code, message: f.message }, { leaseOwner: this.id, refund: f.refund, refundReason: code });
  }
}

let shared: ExtractionWorker | null = null;
export const extractionWorker = () => (shared ??= new ExtractionWorker());
