/**
 * Policy-extraction jobs for the client app: read a policy PDF in the background, keep the result as
 * a reviewable draft in the agency's own database, and save a policy only when the user confirms.
 *
 *   assertAvailable()  extraction switched on (AI_EXTRACTION_ENABLED) and configured (OPENAI_API_KEY);
 *                      checked BEFORE the upload is accepted.
 *   submit()           a finished upload (no insurance type: the AI detects it from the document):
 *                      checks it really is a PDF, stores it (TempFileStore), and in
 *                      ONE transaction creates the job and takes 1 policy credit (ledger + audit; from
 *                      the agent's allocation when an agent uploads, policyCredits.service.ts). The same
 *                      Idempotency-Key from the same user returns the same job without a new charge.
 *   get() / list()     only the job's creator, in the same company, with the stored draft.
 *   persistDraft()     used by the worker: the result and the PDF stored for the agency BEFORE the job
 *                      is reported ready.
 *   saveReview()       the user's corrections, kept on the draft.
 *   retry()            a failed reading again from the kept file: a NEW job with its own credit.
 *   removeJob()        deletes a draft or failed reading (never an active or saved one).
 *   cancel()           ends the job at once (queued or processing), refunds it and stops a running AI call.
 *   finish()           used by the worker: terminal state, timestamps, settles or refunds the credit.
 *   claimForSave() / completeSave() / releaseSave()
 *                      saving a policy from a completed extraction (PolicyService.create): the job is
 *                      locked for one save at a time, its kept PDF is handed over, and it is marked
 *                      saved ONLY after the policy exists. A failed save releases the lock: the user
 *                      can retry without a new extraction or credit.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { withTransaction } from '../../../core/db/transaction.js';
import { runWithContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { resolveModels } from '../../../core/middlewares/tenantContext.middleware.js';
import { getDocumentStore } from '../../tenant/policies/policyDocuments.js';
import { assertCleanUpload } from '../../tenant/vault/vault.storage.js';
import { Tenant, ITenant } from '../tenants/tenant.model.js';
import { ExtractionJob, ExtractionResult, IExtractionJob, ACTIVE_EXTRACTION_STATUSES, ExtractionStatus } from './extractionJob.model.js';
import { assertCanMove, lifecycleOf } from './extractionLifecycle.js';
import { debitForNewJob, refundJob } from './credits.js';
import * as PolicyCredits from './policyCredits.service.js';
import { IMembership } from '../memberships/membership.model.js';
import { failureFor } from './errors.js';
import { INSURANCE_TYPES } from './ai/prompts.js';
import { getTempFileStore } from './storage/localDiskStore.js';

/** Failed, cancelled and saved readings stay listed this long. Drafts awaiting review have no expiry. */
export const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TERMINAL: readonly ExtractionStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

let nudge: () => void = () => undefined;
/** The worker registers itself here so a new job starts at once. */
export const setExtractionNudge = (fn: () => void) => {
  nudge = fn;
};

/** Running jobs of this server: cancelling one stops its AI call at once. */
const stoppers = new Map<string, () => void>();
export const watchStop = (jobId: Types.ObjectId, stop: () => void) => {
  const key = jobId.toString();
  stoppers.set(key, stop);
  return () => {
    stoppers.delete(key);
  };
};

export interface UploadedFile {
  path: string;
  originalname: string;
  size: number;
}

const removeQuietly = (p: string) => fsp.rm(p, { force: true }).catch(() => undefined);

const sha256File = (p: string) =>
  new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (c) => hash.update(c)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });

/** A real PDF starts with "%PDF-" within its first 1024 bytes (the browser's file type is not trusted). */
const looksLikePdf = async (p: string): Promise<boolean> => {
  const handle = await fsp.open(p, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
    return buffer.subarray(0, bytesRead).includes(Buffer.from('%PDF-'));
  } finally {
    await handle.close();
  }
};

/** Display name only (never used as a path), without control characters. */
const safeName = (name: string) => (name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200) || 'policy.pdf');

/** A job with its draft's review form, when it has one. */
export type JobWithDraft = IExtractionJob & { reviewValues?: Record<string, unknown> | null };

export const toPublicJob = (job: JobWithDraft, now = Date.now()) => {
  const expired = !!job.resultExpiresAt && job.resultExpiresAt.getTime() <= now;
  const original = job.pages?.original ?? null;
  const processed = job.pages?.processed ?? null;
  return {
    id: job._id.toString(),
    status: job.status,
    lifecycle: lifecycleOf(job),
    stage: job.stage,
    insuranceType: job.insuranceType ?? null,
    file: { name: job.file.name, sizeBytes: job.file.sizeBytes },
    pages: { original, processed, excluded: original !== null && processed !== null ? Math.max(0, original - processed) : null, maxPages: env.PDF_MAX_PAGES },
    method: job.method,
    result: job.status === 'COMPLETED' && !expired ? job.result ?? null : null,
    error: job.error ? { code: job.error.code, message: job.error.message } : null,
    credit: { charged: !!job.credit?.chargedAt, refunded: !!job.credit?.refundedAt, settled: !!job.credit?.settledAt },
    review: { status: job.savedPolicyId ? 'SAVED' : job.reviewStatus ?? 'PENDING', values: job.reviewValues ?? null },
    canRetry: job.status === 'FAILED' && !job.retriedBy && !!job.storage?.documentKey && !!job.error && failureFor(job.error.code).retryable,
    savedPolicyId: job.savedPolicyId ? job.savedPolicyId.toString() : null,
    documentAvailable: job.status === 'COMPLETED' && !job.savedPolicyId && !!(job.storage?.reviewDocumentId || job.storage?.documentKey),
    cancelRequested: !!job.cancelRequestedAt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
    resultExpiresAt: job.resultExpiresAt,
  };
};

export const assertAvailable = (): void => {
  if (!env.AI_EXTRACTION_ENABLED) throw ApiError.serviceUnavailable('AI policy reading is switched off on this server.', 'AI_EXTRACTION_DISABLED');
  if (!env.OPENAI_API_KEY) throw ApiError.serviceUnavailable('AI policy reading is not configured on this server yet. Please contact support.', 'AI_EXTRACTION_NOT_CONFIGURED');
};

type Member = Pick<IMembership, '_id' | 'role' | 'policyCredits'>;

/**
 * Upload settings, and the credits of the signed-in member: an agent sees their own allocation
 * (scope 'agent'), everyone else the company's pool (scope 'company'). `aiCredits` (remaining =
 * what this member can still use) is kept for older screens.
 */
export const config = async (tenantId: Types.ObjectId, membership: Member) => {
  const credits = await PolicyCredits.forMember(tenantId, membership);
  let available = true;
  let unavailableReason: string | null = null;
  try {
    assertAvailable();
  } catch (error) {
    available = false;
    unavailableReason = (error as ApiError).message;
  }
  const usable = credits.scope === 'agent' ? credits.remaining : credits.unallocated;
  return {
    available,
    unavailableReason,
    maxPages: env.PDF_MAX_PAGES,
    maxFileSizeMb: env.PDF_MAX_FILE_SIZE_MB,
    insuranceTypes: INSURANCE_TYPES,
    model: env.OPENAI_MODEL,
    credits,
    aiCredits: { assigned: credits.scope === 'agent' ? credits.allocated : credits.total, used: credits.used, remaining: usable },
  };
};

/** Cheap check before accepting a large upload (the transaction in submit() is the real one). */
export const assertHasCredit = (tenantId: Types.ObjectId, membership: Member): Promise<void> => PolicyCredits.assertCanUpload(tenantId, membership);

export const findOwn = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId) => {
  if (!Types.ObjectId.isValid(id)) throw new ApiError(404, 'Extraction not found.', undefined, 'EXTRACTION_NOT_FOUND');
  const job = await ExtractionJob.findOne({ _id: id, tenantId, createdBy: userId, environment: env.APP_ENV }).lean();
  if (!job) throw new ApiError(404, 'Extraction not found.', undefined, 'EXTRACTION_NOT_FOUND');
  return job as IExtractionJob;
};

export const submit = async (input: { tenantId: Types.ObjectId; userId: Types.ObjectId; membership: Pick<IMembership, '_id' | 'role'>; idempotencyKey: string; upload: UploadedFile }) => {
  const { tenantId, userId, idempotencyKey, upload } = input;
  const payer = PolicyCredits.payerOf(input.membership);
  const existing = await ExtractionJob.findOne({ tenantId, createdBy: userId, idempotencyKey }).lean();
  if (existing) {
    await removeQuietly(upload.path);
    return { job: existing as IExtractionJob, created: false };
  }
  if (!upload.size || !(await looksLikePdf(upload.path))) {
    await removeQuietly(upload.path);
    throw ApiError.badRequest('Only PDF files can be read. This file is not a PDF.', 'NOT_A_PDF');
  }
  // The PDF may become the policy's document, which customers open in the app: scan it before
  // anything is charged or kept.
  try {
    await assertCleanUpload(upload.path);
  } catch (error) {
    await removeQuietly(upload.path);
    throw error;
  }
  const sha256 = await sha256File(upload.path);
  const store = getTempFileStore();
  const key = await store.adopt(upload.path);
  const jobId = new Types.ObjectId();
  const now = new Date();
  try {
    await withTransaction(async (session) => {
      await ExtractionJob.create(
        [
          {
            _id: jobId,
            environment: env.APP_ENV,
            tenantId,
            createdBy: userId,
            idempotencyKey,
            file: { name: safeName(upload.originalname), sizeBytes: upload.size, sha256 },
            storage: { nodeId: store.nodeId, originalKey: key, limitedKey: null, limitedSha256: null, state: 'ORIGINAL' },
            deadlineAt: new Date(now.getTime() + env.EXTRACTION_JOB_TIMEOUT_MS),
            credit: { chargedAt: now, refundedAt: null, membershipId: payer.kind === 'agent' ? payer.membershipId : null },
          },
        ],
        { session }
      );
      await debitForNewJob({ tenantId, userId, jobId, payer }, session);
    });
  } catch (error) {
    await store.remove(key);
    if ((error as { code?: number }).code === 11000) {
      const raced = await ExtractionJob.findOne({ tenantId, createdBy: userId, idempotencyKey }).lean();
      if (raced) return { job: raced as IExtractionJob, created: false };
    }
    throw error;
  }
  nudge();
  return { job: (await ExtractionJob.findById(jobId).lean()) as IExtractionJob, created: true };
};

/** The stored draft of a job waiting for review (read from the agency's own database). */
const withDraft = async (job: IExtractionJob): Promise<JobWithDraft> => {
  if (job.status !== 'COMPLETED' || job.savedPolicyId) return job;
  const draft = await tenantModels().ExtractionDraft.findOne({ jobId: job._id }).lean();
  return draft ? { ...job, result: draft.result, reviewValues: draft.reviewValues ?? null } : job;
};

export const get = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId): Promise<JobWithDraft> => {
  const job = await findOwn(id, tenantId, userId);
  const end = job.resultExpiresAt ?? job.purgeAt;
  if (TERMINAL.includes(job.status) && end && end.getTime() <= Date.now()) {
    throw new ApiError(410, 'This extraction result has expired. Upload the PDF again to read it.', undefined, 'RESULT_EXPIRED');
  }
  return withDraft(job);
};

export type JobView = 'all' | 'active' | 'review' | 'failed' | 'saved';
const VIEW_FILTER: Record<Exclude<JobView, 'all'>, Record<string, unknown>> = {
  active: { status: { $in: ACTIVE_EXTRACTION_STATUSES } },
  review: { status: 'COMPLETED', savedPolicyId: null },
  failed: { status: { $in: ['FAILED', 'CANCELLED'] } },
  saved: { savedPolicyId: { $ne: null } },
};

/** This user's readings in this company, newest first. A failed job that was retried is replaced by its retry. */
export const list = async (tenantId: Types.ObjectId, userId: Types.ObjectId, q: { view: JobView; page: number; limit: number }) => {
  const base = { tenantId, createdBy: userId, environment: env.APP_ENV, retriedBy: null, $or: [{ resultExpiresAt: null }, { resultExpiresAt: { $gt: new Date() } }] };
  const filter = q.view === 'all' ? base : { ...base, ...VIEW_FILTER[q.view] };
  const [rows, total, active, review, failed, saved] = await Promise.all([
    ExtractionJob.find(filter).select('-result').sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    ExtractionJob.countDocuments(filter),
    ExtractionJob.countDocuments({ ...base, ...VIEW_FILTER.active }),
    ExtractionJob.countDocuments({ ...base, ...VIEW_FILTER.review }),
    ExtractionJob.countDocuments({ ...base, ...VIEW_FILTER.failed }),
    ExtractionJob.countDocuments({ ...base, ...VIEW_FILTER.saved }),
  ]);
  return { jobs: rows.map((r) => toPublicJob(r as IExtractionJob)), counts: { active, review, failed, saved }, page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) };
};

/**
 * Stores the result and the PDF for the agency. Safe to repeat: a recovered run reuses the stored
 * document and overwrites the same draft. Called by the worker before the job is finished.
 */
export const persistDraft = async (jobId: Types.ObjectId, leaseOwner: string, value: { result: ExtractionResult; insuranceType: string | null }, documentPath: string | null) => {
  const job = await ExtractionJob.findOne({ _id: jobId, 'lease.owner': leaseOwner }).lean();
  if (!job) return false;
  const tenant = await Tenant.findById(job.tenantId).lean();
  if (!tenant) throw new Error('Tenant not found');
  const models = await resolveModels(tenant as ITenant);
  let documentId = job.storage.reviewDocumentId ?? null;
  if (!documentId) {
    if (!documentPath) throw new Error('No document to keep');
    documentId = await getDocumentStore().saveCopy(job.tenantId.toString(), documentPath);
    const kept = await ExtractionJob.updateOne({ _id: jobId, 'lease.owner': leaseOwner }, { $set: { 'storage.reviewDocumentId': documentId } });
    if (kept.modifiedCount !== 1) {
      await getDocumentStore().remove(job.tenantId.toString(), documentId).catch(() => undefined);
      return false;
    }
  }
  // Awaited inside the context: a Mongoose query only runs (and is tenant-scoped) when awaited.
  await runWithContext({ tenantId: job.tenantId, models }, async () => {
    await models.ExtractionDraft.updateOne({ jobId }, { $set: { result: value.result, insuranceType: value.insuranceType }, $setOnInsert: { createdBy: job.createdBy } }, { upsert: true });
  });
  return true;
};

/** Removes the draft and its PDF of a job that ended without a result (a run that lost its lease). */
export const discardUnusedDraft = async (jobId: Types.ObjectId) => {
  const job = await ExtractionJob.findById(jobId).lean();
  if (!job || job.status === 'COMPLETED' || ACTIVE_EXTRACTION_STATUSES.includes(job.status)) return;
  const tenant = await Tenant.findById(job.tenantId).lean();
  if (tenant) {
    const models = await resolveModels(tenant as ITenant).catch(() => null);
    if (models) {
      await runWithContext({ tenantId: job.tenantId, models }, async () => {
        await models.ExtractionDraft.deleteOne({ jobId });
      });
    }
  }
  if (job.storage.reviewDocumentId) {
    await getDocumentStore().remove(job.tenantId.toString(), job.storage.reviewDocumentId).catch(() => undefined);
    await ExtractionJob.updateOne({ _id: jobId }, { $set: { 'storage.reviewDocumentId': null } });
  }
};

/** Keeps the user's corrections on the draft. Never starts another AI reading. */
export const saveReview = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId, values: Record<string, unknown>) => {
  const job = await get(id, tenantId, userId);
  assertCanMove(lifecycleOf(job), 'review_in_progress');
  const now = new Date();
  const saved = await tenantModels().ExtractionDraft.updateOne({ jobId: job._id }, { $set: { reviewValues: values, reviewedAt: now } });
  if (saved.matchedCount !== 1) throw new ApiError(404, 'This draft is no longer available.', undefined, 'DRAFT_NOT_FOUND');
  await ExtractionJob.updateOne({ _id: job._id, status: 'COMPLETED', savedPolicyId: null }, { $set: { reviewStatus: 'IN_PROGRESS' } });
  return get(id, tenantId, userId);
};

/** A failed reading again from the kept file: a new job and credit (a double click gets the same job). */
export const retry = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId, membership: Pick<IMembership, '_id' | 'role'>) => {
  assertAvailable();
  const job = await findOwn(id, tenantId, userId);
  const idempotencyKey = `retry-${job._id.toString()}`;
  if (job.retriedBy) {
    const existing = await ExtractionJob.findOne({ tenantId, createdBy: userId, idempotencyKey }).lean();
    if (existing) return existing as IExtractionJob;
  }
  if (job.status !== 'FAILED' || !job.error || !failureFor(job.error.code).retryable) throw ApiError.conflict('This reading cannot be retried. Upload the PDF again.', 'NOT_RETRYABLE');
  const store = getTempFileStore();
  const key = job.storage.documentKey;
  if (!key || !store.canAccess(job.storage.nodeId) || !(await store.exists(key))) throw ApiError.conflict('The uploaded file is no longer available. Upload the PDF again.', 'FILE_UNAVAILABLE');
  // A refund that was interrupted is finished first, so the retry never costs a second credit.
  if (job.credit.refundDue && !job.credit.refundedAt) await refundJob(job._id, job.error.code);
  const payer = PolicyCredits.payerOf(membership);
  const jobId = new Types.ObjectId();
  const now = new Date();
  try {
    await withTransaction(async (session) => {
      const taken = await ExtractionJob.updateOne({ _id: job._id, status: 'FAILED', retriedBy: null, 'storage.documentKey': key }, { $set: { retriedBy: jobId, 'storage.documentKey': null } }, { session });
      if (taken.modifiedCount !== 1) throw ApiError.conflict('This reading is already being retried.', 'RETRY_IN_PROGRESS');
      await ExtractionJob.create(
        [
          {
            _id: jobId,
            environment: env.APP_ENV,
            tenantId,
            createdBy: userId,
            idempotencyKey,
            retryOf: job._id,
            file: job.file,
            storage: { nodeId: job.storage.nodeId, originalKey: key, limitedKey: null, limitedSha256: null, state: 'ORIGINAL' },
            deadlineAt: new Date(now.getTime() + env.EXTRACTION_JOB_TIMEOUT_MS),
            credit: { chargedAt: now, refundedAt: null, membershipId: payer.kind === 'agent' ? payer.membershipId : null },
          },
        ],
        { session }
      );
      await debitForNewJob({ tenantId, userId, jobId, payer }, session);
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 11000 || code === 'RETRY_IN_PROGRESS') {
      const raced = await ExtractionJob.findOne({ tenantId, createdBy: userId, idempotencyKey }).lean();
      if (raced) return raced as IExtractionJob;
    }
    throw error;
  }
  nudge();
  return (await ExtractionJob.findById(jobId).lean()) as IExtractionJob;
};

/** Deletes a draft or a failed / cancelled reading. A spent credit stays spent. */
export const removeJob = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId) => {
  const job = await findOwn(id, tenantId, userId);
  if (ACTIVE_EXTRACTION_STATUSES.includes(job.status)) throw ApiError.conflict('This PDF is still being read. Cancel it first.', 'EXTRACTION_ACTIVE');
  if (job.savedPolicyId) throw ApiError.conflict('A policy was saved from this PDF, so it stays in your history.', 'ALREADY_SAVED');
  if (job.credit?.refundDue && !job.credit.refundedAt) await refundJob(job._id, job.error?.code ?? 'REFUND');
  const now = new Date();
  const removed = await ExtractionJob.findOneAndDelete({ _id: job._id, tenantId, createdBy: userId, status: { $in: TERMINAL }, savedPolicyId: null, $or: [{ 'saveLock.expiresAt': null }, { 'saveLock.expiresAt': { $lte: now } }] }).lean();
  if (!removed) throw ApiError.conflict('This policy is being saved. Wait a moment.', 'SAVE_IN_PROGRESS');
  await tenantModels().ExtractionDraft.deleteOne({ jobId: job._id });
  if (removed.storage.reviewDocumentId) await getDocumentStore().remove(tenantId.toString(), removed.storage.reviewDocumentId).catch(() => undefined);
  const store = getTempFileStore();
  if (removed.storage.documentKey && store.canAccess(removed.storage.nodeId)) await store.remove(removed.storage.documentKey).catch(() => undefined);
};

export const cancel = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId) => {
  const job = await get(id, tenantId, userId);
  if (ACTIVE_EXTRACTION_STATUSES.includes(job.status)) {
    const queued = job.status === 'QUEUED';
    // Ending the job also takes its lease away, so a worker running it (on any server) can't finish it.
    const cancelled = await finish(job._id, 'CANCELLED', { code: 'CANCELLED', message: 'Cancelled. Your credit was refunded.' }, { refund: true, refundReason: queued ? 'CANCELLED_BEFORE_START' : 'CANCELLED_DURING_PROCESSING', set: { cancelRequestedAt: new Date() } });
    if (cancelled) stoppers.get(job._id.toString())?.();
    if (cancelled && queued) {
      const store = getTempFileStore();
      if (store.canAccess(job.storage.nodeId) && job.storage.originalKey) await store.remove(job.storage.originalKey);
      await ExtractionJob.updateOne({ _id: job._id }, { $set: { 'storage.originalKey': null, 'storage.state': 'DELETED' } });
    }
  }
  return (await ExtractionJob.findById(job._id).lean()) as IExtractionJob;
};

/**
 * Locks a COMPLETED, unexpired, unsaved job of this user for saving a policy from it, and returns the
 * job with its stored document (documentId), or for an older job the local path of its kept PDF.
 */
export const claimForSave = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId, owner: string) => {
  const job = await get(id, tenantId, userId);
  if (job.savedPolicyId) throw new ApiError(409, 'A policy was already saved from this PDF.', { policyId: job.savedPolicyId.toString() }, 'ALREADY_SAVED');
  if (job.status !== 'COMPLETED') throw ApiError.conflict('This PDF has not been read successfully.', 'EXTRACTION_NOT_COMPLETED');
  const now = new Date();
  const locked = await ExtractionJob.findOneAndUpdate(
    { _id: job._id, tenantId, createdBy: userId, status: 'COMPLETED', savedPolicyId: null, $and: [{ $or: [{ resultExpiresAt: null }, { resultExpiresAt: { $gt: now } }] }, { $or: [{ 'saveLock.expiresAt': null }, { 'saveLock.expiresAt': { $lte: now } }] }] },
    { $set: { 'saveLock.owner': owner, 'saveLock.expiresAt': new Date(now.getTime() + 2 * 60_000) } },
    { returnDocument: 'after' }
  ).lean();
  if (!locked) throw ApiError.conflict('This policy is already being saved. Wait a moment.', 'SAVE_IN_PROGRESS');
  const reviewDocumentId = locked.storage.reviewDocumentId ?? null;
  if (reviewDocumentId) {
    const stream = await getDocumentStore().open(tenantId.toString(), reviewDocumentId);
    stream?.destroy();
    if (stream) return { job: locked as IExtractionJob, documentId: reviewDocumentId, documentPath: null };
  }
  const store = getTempFileStore();
  const key = locked.storage.documentKey;
  const documentPath = key && store.canAccess(locked.storage.nodeId) && (await store.exists(key)) ? store.pathOf(key) : null;
  return { job: locked as IExtractionJob, documentId: null, documentPath };
};

/** The policy exists: mark the job saved (once), remove the draft; its stored PDF now belongs to the policy. */
export const completeSave = async (jobId: Types.ObjectId, owner: string, policyId: Types.ObjectId) => {
  const job = await ExtractionJob.findOneAndUpdate(
    { _id: jobId, 'saveLock.owner': owner, savedPolicyId: null },
    { $set: { savedPolicyId: policyId, reviewStatus: 'SAVED', result: null, purgeAt: new Date(Date.now() + HISTORY_RETENTION_MS), 'saveLock.owner': null, 'saveLock.expiresAt': null } },
    { returnDocument: 'before' }
  ).lean();
  const store = getTempFileStore();
  if (job?.storage.documentKey && store.canAccess(job.storage.nodeId)) await store.remove(job.storage.documentKey).catch(() => undefined);
  await ExtractionJob.updateOne({ _id: jobId }, { $set: { 'storage.documentKey': null, 'storage.reviewDocumentId': null } });
  await tenantModels().ExtractionDraft.deleteOne({ jobId });
};

/**
 * The uploaded PDF of this user's completed, unsaved job, for showing it beside the policy form
 * while it is reviewed (null when it is no longer held).
 */
export const documentForReview = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId) => {
  const job = await get(id, tenantId, userId);
  if (job.status !== 'COMPLETED' || job.savedPolicyId) return null;
  if (job.storage.reviewDocumentId) {
    const stream = await getDocumentStore().open(tenantId.toString(), job.storage.reviewDocumentId);
    return stream ? { stream, fileName: job.file.name } : null;
  }
  const store = getTempFileStore();
  const key = job.storage.documentKey;
  if (!key || !store.canAccess(job.storage.nodeId) || !(await store.exists(key))) return null;
  return { stream: fs.createReadStream(store.pathOf(key)), fileName: job.file.name };
};

/** The save failed: unlock, keep the result and the PDF for a retry. */
export const releaseSave = async (jobId: Types.ObjectId, owner: string) => {
  await ExtractionJob.updateOne({ _id: jobId, 'saveLock.owner': owner }, { $set: { 'saveLock.owner': null, 'saveLock.expiresAt': null } });
};

/**
 * Moves an active job to a terminal state once (conditional update). COMPLETED settles the credit in
 * that same update; anything else records that a refund is due, then refunds (an interrupted refund
 * is finished by the worker's sweep). Returns false when the job was no longer active.
 */
export const finish = async (
  jobId: Types.ObjectId,
  status: 'COMPLETED' | 'FAILED' | 'CANCELLED',
  error: { code: string; message: string } | null,
  options: { fromStatuses?: ExtractionStatus[]; set?: Record<string, unknown>; refund?: boolean; refundReason?: string; leaseOwner?: string } = {}
): Promise<boolean> => {
  const now = new Date();
  const end = status === 'COMPLETED' ? null : new Date(now.getTime() + HISTORY_RETENTION_MS);
  const refund = status !== 'COMPLETED' && (options.refund ?? (error ? failureFor(error.code).refund : false));
  const filter: Record<string, unknown> = { _id: jobId, status: { $in: options.fromStatuses ?? ACTIVE_EXTRACTION_STATUSES } };
  if (options.leaseOwner) filter['lease.owner'] = options.leaseOwner;
  const updated = await ExtractionJob.updateOne(filter, {
    $set: {
      status,
      stage: 'DONE',
      error,
      finishedAt: now,
      resultExpiresAt: end,
      purgeAt: end,
      'lease.owner': null,
      'lease.expiresAt': null,
      ...(status === 'COMPLETED' ? { 'credit.settledAt': now, reviewStatus: 'PENDING' } : {}),
      ...(refund ? { 'credit.refundDue': true } : {}),
      ...(options.set ?? {}),
    },
  });
  if (updated.modifiedCount !== 1) return false;
  if (refund) await refundJob(jobId, options.refundReason ?? error?.code ?? 'REFUND');
  return true;
};
