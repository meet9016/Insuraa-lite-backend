/**
 * Policy-extraction jobs for the client app (milestone 1: read a policy PDF, show the fields; nothing
 * is saved as a policy and no PDF is kept).
 *
 *   assertAvailable()  extraction switched on (AI_EXTRACTION_ENABLED) and configured (OPENAI_API_KEY);
 *                      checked BEFORE the upload is accepted.
 *   submit()           a finished upload (no insurance type: the AI detects it from the document):
 *                      checks it really is a PDF, stores it (TempFileStore), and in
 *                      ONE transaction creates the job and takes 1 policy credit (ledger + audit; from
 *                      the agent's allocation when an agent uploads, policyCredits.service.ts). The same
 *                      Idempotency-Key from the same user returns the same job without a new charge.
 *   get()              only the job's creator, in the same company; results are refused after 2 hours
 *                      (410 RESULT_EXPIRED), checked here on every read (not left to the TTL index).
 *   cancel()           queued: cancelled and refunded; processing: stopped at the next stage, no refund.
 *   finish()           used by the worker: terminal state, timestamps, 2-hour retention, refund rule.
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
import { ExtractionJob, IExtractionJob, ACTIVE_EXTRACTION_STATUSES, ExtractionStatus } from './extractionJob.model.js';
import { debitForNewJob, refundJob } from './credits.js';
import * as PolicyCredits from './policyCredits.service.js';
import { IMembership } from '../memberships/membership.model.js';
import { failureFor } from './errors.js';
import { INSURANCE_TYPES } from './ai/prompts.js';
import { getTempFileStore } from './storage/localDiskStore.js';

export const RESULT_RETENTION_MS = 2 * 60 * 60 * 1000;
const TERMINAL: readonly ExtractionStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

let nudge: () => void = () => undefined;
/** The worker registers itself here so a new job starts at once. */
export const setExtractionNudge = (fn: () => void) => {
  nudge = fn;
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

export const toPublicJob = (job: IExtractionJob, now = Date.now()) => {
  const expired = !!job.resultExpiresAt && job.resultExpiresAt.getTime() <= now;
  const original = job.pages?.original ?? null;
  const processed = job.pages?.processed ?? null;
  return {
    id: job._id.toString(),
    status: job.status,
    stage: job.stage,
    insuranceType: job.insuranceType ?? null,
    file: { name: job.file.name, sizeBytes: job.file.sizeBytes },
    pages: { original, processed, excluded: original !== null && processed !== null ? Math.max(0, original - processed) : null, maxPages: env.PDF_MAX_PAGES },
    method: job.method,
    result: job.status === 'COMPLETED' && !expired ? job.result : null,
    error: job.error ? { code: job.error.code, message: job.error.message } : null,
    credit: { charged: !!job.credit?.chargedAt, refunded: !!job.credit?.refundedAt },
    savedPolicyId: job.savedPolicyId ? job.savedPolicyId.toString() : null,
    documentAvailable: !!job.storage?.documentKey && !job.savedPolicyId,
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
    resultRetentionMinutes: RESULT_RETENTION_MS / 60_000,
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

export const get = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId) => {
  const job = await findOwn(id, tenantId, userId);
  const end = job.resultExpiresAt ?? job.purgeAt;
  if (TERMINAL.includes(job.status) && end && end.getTime() <= Date.now()) {
    throw new ApiError(410, 'This extraction result has expired (results are kept for 2 hours). Upload the PDF again to read it.', undefined, 'RESULT_EXPIRED');
  }
  return job;
};

export const cancel = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId) => {
  const job = await get(id, tenantId, userId);
  if (job.status === 'QUEUED') {
    const cancelled = await finish(job._id, 'CANCELLED', { code: 'CANCELLED', message: 'Cancelled before processing started. Your credit was refunded.' }, { fromStatuses: ['QUEUED'], refund: true, refundReason: 'CANCELLED_BEFORE_START' });
    if (cancelled) {
      const store = getTempFileStore();
      if (store.canAccess(job.storage.nodeId) && job.storage.originalKey) await store.remove(job.storage.originalKey);
      return (await ExtractionJob.findById(job._id).lean()) as IExtractionJob;
    }
  }
  if (ACTIVE_EXTRACTION_STATUSES.includes(job.status)) {
    await ExtractionJob.updateOne({ _id: job._id, status: { $in: ACTIVE_EXTRACTION_STATUSES }, cancelRequestedAt: null }, { $set: { cancelRequestedAt: new Date() } });
  }
  return (await ExtractionJob.findById(job._id).lean()) as IExtractionJob;
};

/**
 * Locks a COMPLETED, unexpired, unsaved job of this user for saving a policy from it, and returns the
 * job with the local path of its kept PDF (or null when this server doesn't hold it).
 */
export const claimForSave = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId, owner: string) => {
  const job = await get(id, tenantId, userId);
  if (job.savedPolicyId) throw new ApiError(409, 'A policy was already saved from this PDF.', { policyId: job.savedPolicyId.toString() }, 'ALREADY_SAVED');
  if (job.status !== 'COMPLETED') throw ApiError.conflict('This PDF has not been read successfully.', 'EXTRACTION_NOT_COMPLETED');
  const now = new Date();
  const locked = await ExtractionJob.findOneAndUpdate(
    { _id: job._id, tenantId, createdBy: userId, status: 'COMPLETED', savedPolicyId: null, resultExpiresAt: { $gt: now }, $or: [{ 'saveLock.expiresAt': null }, { 'saveLock.expiresAt': { $lte: now } }] },
    { $set: { 'saveLock.owner': owner, 'saveLock.expiresAt': new Date(now.getTime() + 2 * 60_000) } },
    { returnDocument: 'after' }
  ).lean();
  if (!locked) throw ApiError.conflict('This policy is already being saved. Wait a moment.', 'SAVE_IN_PROGRESS');
  const store = getTempFileStore();
  const key = locked.storage.documentKey;
  const documentPath = key && store.canAccess(locked.storage.nodeId) && (await store.exists(key)) ? store.pathOf(key) : null;
  return { job: locked as IExtractionJob, documentPath };
};

/** The policy exists: mark the job saved (once) and delete its kept PDF copy. */
export const completeSave = async (jobId: Types.ObjectId, owner: string, policyId: Types.ObjectId) => {
  const job = await ExtractionJob.findOneAndUpdate(
    { _id: jobId, 'saveLock.owner': owner, savedPolicyId: null },
    { $set: { savedPolicyId: policyId, 'saveLock.owner': null, 'saveLock.expiresAt': null } },
    { returnDocument: 'before' }
  ).lean();
  const store = getTempFileStore();
  if (job?.storage.documentKey && store.canAccess(job.storage.nodeId)) await store.remove(job.storage.documentKey).catch(() => undefined);
  await ExtractionJob.updateOne({ _id: jobId }, { $set: { 'storage.documentKey': null } });
};

/**
 * Local path of the uploaded PDF of this user's completed, unsaved, unexpired job, for showing it
 * beside the policy form while it is reviewed (null when this server doesn't hold it).
 */
export const documentForReview = async (id: string, tenantId: Types.ObjectId, userId: Types.ObjectId) => {
  const job = await get(id, tenantId, userId);
  if (job.status !== 'COMPLETED' || job.savedPolicyId) return null;
  const store = getTempFileStore();
  const key = job.storage.documentKey;
  if (!key || !store.canAccess(job.storage.nodeId) || !(await store.exists(key))) return null;
  return { path: store.pathOf(key), fileName: job.file.name };
};

/** The save failed: unlock, keep the result and the PDF for a retry. */
export const releaseSave = async (jobId: Types.ObjectId, owner: string) => {
  await ExtractionJob.updateOne({ _id: jobId, 'saveLock.owner': owner }, { $set: { 'saveLock.owner': null, 'saveLock.expiresAt': null } });
};

/**
 * Moves an active job to a terminal state once (conditional update), then refunds when asked.
 * Returns false when the job was no longer active (someone else finished it).
 */
export const finish = async (
  jobId: Types.ObjectId,
  status: 'COMPLETED' | 'FAILED' | 'CANCELLED',
  error: { code: string; message: string } | null,
  options: { fromStatuses?: ExtractionStatus[]; set?: Record<string, unknown>; refund?: boolean; refundReason?: string; leaseOwner?: string } = {}
): Promise<boolean> => {
  const now = new Date();
  const end = new Date(now.getTime() + RESULT_RETENTION_MS);
  const filter: Record<string, unknown> = { _id: jobId, status: { $in: options.fromStatuses ?? ACTIVE_EXTRACTION_STATUSES } };
  if (options.leaseOwner) filter['lease.owner'] = options.leaseOwner;
  const updated = await ExtractionJob.updateOne(filter, {
    $set: { status, stage: 'DONE', error, finishedAt: now, resultExpiresAt: end, purgeAt: end, 'lease.owner': null, 'lease.expiresAt': null, ...(options.set ?? {}) },
  });
  if (updated.modifiedCount !== 1) return false;
  const refund = options.refund ?? (error ? failureFor(error.code).refund : false);
  if (refund) await refundJob(jobId, options.refundReason ?? error?.code ?? 'REFUND');
  return true;
};
