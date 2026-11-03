/**
 * Cleanup of a failed job: removes what it created in Atlas for its client, in the background.
 *
 * requestCleanup()  Super Admin clicks "Clean up" (FAILED_NEEDS_REVIEW jobs only, never a live
 *                   client). Returns at once; asking again while it runs changes nothing.
 * runCleanup()      the worker does the work with the shared removal steps (atlasRemoval.ts:
 *                   verify ownership, delete user, cluster, wait, project, clear records), saving
 *                   progress in job.cleanup so an interrupted cleanup continues where it stopped.
 *
 * Only the project registered for THIS job's client is ever touched. Temporary Atlas errors are
 * retried (up to 8 times); after 60 minutes or a permanent error it stops as FAILED.
 */
import { Types } from 'mongoose';
import { env } from '../../../../config/env.js';
import { ApiError } from '../../../../core/http/apiError.js';
import * as AuditService from '../../audit/audit.service.js';
import { IAuditLog } from '../../audit/auditLog.model.js';
import { Tenant } from '../../tenants/tenant.model.js';
import { ProvisioningJob } from '../provisioningJob.model.js';
import { ACTIVE_CLEANUP_STATUSES, CLEANUP_STEPS } from '../atlasRegistry.shared.js';
import { classify, ProvisioningError, safeCode } from './errors.js';
import { nudgeWorker } from './helpers.js';
import { RemovalStep, removeAtlasResources } from './atlasRemoval.js';

type CleanupStep = (typeof CLEANUP_STEPS)[number];
const CLEANUP_TIMEOUT_MS = 60 * 60 * 1000;
const CLEANUP_MAX_ATTEMPTS = 8;

const isRunning = (status?: string) => ACTIVE_CLEANUP_STATUSES.includes((status ?? 'NONE') as never);

export async function requestCleanup(jobId: string, actor: IAuditLog['actor']) {
  if (!Types.ObjectId.isValid(jobId)) throw ApiError.badRequest('Invalid job id.');
  const job = await ProvisioningJob.findById(jobId);
  if (!job || job.environment !== env.APP_ENV) throw ApiError.notFound('Provisioning job not found.');
  if (job.status !== 'FAILED_NEEDS_REVIEW') throw ApiError.badRequest('Only jobs that need review can be cleaned up.');
  const tenant = await Tenant.findById(job.tenantId).lean();
  if (tenant?.infra?.status === 'READY') throw ApiError.badRequest('This client is live; its infrastructure is not removed here.');
  if (isRunning(job.cleanup?.status)) return job.toObject();

  const now = new Date();
  job.cleanup = { status: 'PENDING', step: 'VERIFY_OWNERSHIP', attempts: 0, errorCode: null, requestedAt: now, stepStartedAt: now, nextAttemptAt: now, completedAt: null };
  await job.save();
  await AuditService.record({ actor, action: 'provisioning.cleanup.requested', resourceType: 'ProvisioningJob', resourceId: jobId });
  nudgeWorker();
  return job.toObject();
}

export async function runCleanup(jobId: Types.ObjectId, stillOwner: () => Promise<boolean>): Promise<void> {
  const job = await ProvisioningJob.findById(jobId);
  if (!job || job.status !== 'FAILED_NEEDS_REVIEW' || !isRunning(job.cleanup?.status)) return;
  if (job.cleanup.status === 'PENDING') {
    job.cleanup.status = 'IN_PROGRESS';
    job.cleanup.step ??= 'VERIFY_OWNERSHIP';
    await job.save();
  }
  const setStep = async (step: CleanupStep) => {
    job.cleanup.step = step;
    job.cleanup.stepStartedAt = new Date();
    await job.save();
  };
  /** Release the job and check again on the next poll (Atlas is still deleting). */
  const checkLater = async () => {
    job.cleanup.nextAttemptAt = new Date(Date.now() + env.PROVISIONING_WORKER_INTERVAL_MS);
    job.lease = { owner: null, expiresAt: null };
    await job.save();
  };

  try {
    const tenant = await Tenant.findById(job.tenantId).select('infra.status').lean();
    if (tenant?.infra?.status === 'READY') throw new ProvisioningError('CLEANUP_REFUSED_TENANT_READY', false);
    const outcome = await removeAtlasResources({
      tenantId: job.tenantId,
      step: (job.cleanup.step ?? 'VERIFY_OWNERSHIP') as RemovalStep,
      setStep,
      stillOwner,
      startedAt: job.cleanup.requestedAt ?? new Date(),
      timeoutMs: CLEANUP_TIMEOUT_MS,
      includeReadyClient: false,
    });
    if (outcome === 'lost') return;
    if (outcome === 'wait') return checkLater();

    // The slot was given back in CLEAR_REGISTRY (slotReleasedAt); a retry reserves a new one.
    job.organizationId = null;
    job.projectId = null;
    job.clusterId = null;
    job.currentStep = null;
    job.lease = { owner: null, expiresAt: null };
    job.cleanup.status = 'COMPLETED';
    job.cleanup.step = null;
    job.cleanup.errorCode = null;
    job.cleanup.nextAttemptAt = null;
    job.cleanup.completedAt = new Date();
    await job.save();
    await AuditService.record({ actor: { kind: 'worker', id: 'provisioning' }, action: 'provisioning.job.cleaned_up', resourceType: 'ProvisioningJob', resourceId: job._id.toString(), metadata: { tenantId: job.tenantId.toString() } });
  } catch (raw) {
    const error = classify(raw);
    job.lease = { owner: null, expiresAt: null };
    job.cleanup.errorCode = safeCode(error.code);
    job.cleanup.attempts += 1;
    if (error.retryable && job.cleanup.attempts < CLEANUP_MAX_ATTEMPTS) {
      job.cleanup.nextAttemptAt = new Date(Date.now() + Math.min(15 * 60_000, env.PROVISIONING_RETRY_BASE_MS * 2 ** (job.cleanup.attempts - 1)));
    } else {
      job.cleanup.status = 'FAILED';
      job.cleanup.nextAttemptAt = null;
    }
    await job.save();
    await AuditService.record({
      actor: { kind: 'worker', id: 'provisioning' },
      action: 'provisioning.cleanup.step_failed',
      resourceType: 'ProvisioningJob',
      resourceId: job._id.toString(),
      metadata: { step: job.cleanup.step, errorCode: job.cleanup.errorCode, status: job.cleanup.status, attempts: job.cleanup.attempts },
    });
  }
}
