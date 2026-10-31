/**
 * Provisioning: gives a client its own Atlas project, free M0 cluster and database.
 * This file is the entry point; the work itself lives in ./provisioning/:
 *
 *   provisioning/steps/1-…10-*.ts   the 10 steps, one file each (list in steps/index.ts)
 *   provisioning/runJob.ts          runs the steps in order and handles failures/retries
 *   provisioning/cleanup.ts         removes a failed job's Atlas resources (background)
 *   provisioning/helpers.ts         names, organization check, ownership check, DB connection
 *   provisioning/errors.ts          which failures are retried and which need review
 *
 * Flow: a Super Admin creates a client, or a company completes its verified registration ->
 * requestProvisioning() opens ONE job for it -> the worker (jobs/provisioning.worker.ts) calls
 * runJob() -> steps 1..10 -> client READY (the trial starts). Both paths use exactly these steps.
 *
 * Super Admin actions: retry(), markForReview(), cleanup(). Provisioning may be started only by an
 * active Super Admin, or by a COMPLETED registration for its own company (email and phone verified,
 * checked in the database). Unverified signups never create Atlas resources. Only the configured
 * organization (ATLAS_ORG_ID) is used.
 *
 * Lifecycle: only a client that is being prepared or is usable may be provisioned
 * (PROVISIONABLE_STATES): never one being deleted or deleted, with its trial over, or suspended.
 * Checked on request and retry, again right after a new job is opened (so a deletion confirmed at the
 * same moment is seen), and by the worker before EVERY step (runJob.ts), so no Atlas call is made
 * for a client that became ineligible meanwhile.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { AuditService } from '../audit/audit.service.js';
import { IAuditLog } from '../audit/auditLog.model.js';
import { User } from '../users/user.model.js';
import { Tenant } from '../tenants/tenant.model.js';
import { provisioningBlockReason } from '../tenants/tenantLifecycle.js';
import { currentState } from '../tenants/tenantLifecycle.service.js';
import { RegistrationService } from '../registrations/registration.service.js';
import { ProvisioningJob } from './provisioningJob.model.js';
import { AtlasRegistryService } from './atlasRegistry.service.js';
import { ACTIVE_CLEANUP_STATUSES } from './atlasRegistry.shared.js';
import { ACTIVE_JOB_STATUSES, nudgeWorker, setTenantInfraStatus, stopIdleJobs, syncProvisioningLifecycle } from './provisioning/helpers.js';
import { runJob } from './provisioning/runJob.js';
import { requestCleanup, runCleanup } from './provisioning/cleanup.js';

// Used elsewhere (server.ts, migration, Super Admin views, tests).
export { provisioningNames, projectOwnership, setProvisioningNudge } from './provisioning/helpers.js';
export { ProvisioningError } from './provisioning/errors.js';

/** Only an active Super Admin, or this company's own completed registration, may start provisioning. */
const assertMayProvision = async (actor: IAuditLog['actor'], tenantId: Types.ObjectId) => {
  const superAdmin = actor.kind === 'user' && !!actor.id && Types.ObjectId.isValid(actor.id) && !!(await User.exists({ _id: actor.id, isSuperAdmin: true, status: 'active' }));
  // A completed (email- and phone-verified) registration may provision ITS OWN company, once.
  const registration = actor.kind === 'system' && typeof actor.id === 'string' && actor.id.startsWith('registration:') && (await RegistrationService.isCompletedFor(actor.id.slice('registration:'.length), tenantId));
  const allowed = superAdmin || registration;
  if (!allowed) throw ApiError.forbidden('Only a Super Admin can start provisioning.', 'PROVISIONING_NOT_ALLOWED');
};

/** The client, if its lifecycle state allows provisioning; otherwise 409 PROVISIONING_NOT_ALLOWED. */
const assertProvisionable = async (tenantId: Types.ObjectId) => {
  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant) throw ApiError.notFound('Client not found.');
  const reason = provisioningBlockReason(currentState(tenant));
  if (reason) throw ApiError.conflict(reason, 'PROVISIONING_NOT_ALLOWED');
  return tenant;
};

const findJob = async (jobId: string) => {
  if (!Types.ObjectId.isValid(jobId)) throw ApiError.badRequest('Invalid job id.');
  const job = await ProvisioningJob.findById(jobId);
  if (!job || job.environment !== env.APP_ENV) throw ApiError.notFound('Provisioning job not found.');
  return job;
};

export class ProvisioningService {
  /** Opens (or returns) the client's provisioning job. Super Admin or its completed registration. Safe to call twice. */
  static async requestProvisioning(tenantId: Types.ObjectId, actor: IAuditLog['actor']) {
    if (env.PROVISIONING_MODE === 'off') throw ApiError.badRequest('Provisioning is turned off (PROVISIONING_MODE=off).');
    await assertMayProvision(actor, tenantId);
    const tenant = await assertProvisionable(tenantId);
    if (tenant.infra?.status === 'READY') throw ApiError.conflict('This client is already provisioned.', 'ALREADY_PROVISIONED');

    const { job, created } = await AtlasRegistryService.openProvisioningJob({ tenantId, type: 'PROVISION_TENANT', idempotencyKey: `provision-tenant-${tenantId.toString()}` });
    if (created) {
      // Read the state again AFTER the job exists: a deletion confirmed at the same moment is seen
      // here (or the deletion sees this job). The job is stopped before the worker takes it.
      const after = await Tenant.findById(tenantId).lean();
      const late = after ? provisioningBlockReason(currentState(after)) : 'Client not found.';
      if (late) {
        await stopIdleJobs(tenantId, 'provisioning-request');
        throw ApiError.conflict(late, 'PROVISIONING_NOT_ALLOWED');
      }
      await setTenantInfraStatus(tenantId, 'PENDING');
      await Tenant.updateOne({ _id: tenantId }, { $set: { 'infra.lastJobId': job._id } });
      await AuditService.record({ actor, action: 'provisioning.job.requested', resourceType: 'ProvisioningJob', resourceId: job._id.toString(), metadata: { tenantId: tenantId.toString() } });
    }
    nudgeWorker();
    return { job, created };
  }

  /** Super Admin: run a FAILED_NEEDS_REVIEW or WAITING_CAPACITY job again now (continues where it stopped). */
  static async retry(jobId: string, actor: IAuditLog['actor']) {
    const job = await findJob(jobId);
    if (!['FAILED_NEEDS_REVIEW', 'WAITING_CAPACITY'].includes(job.status)) throw ApiError.badRequest('Only failed or waiting jobs can be retried.');
    if (ACTIVE_CLEANUP_STATUSES.includes(job.cleanup?.status ?? 'NONE')) throw ApiError.conflict('Cleanup is still running for this job. Retry when it has finished.', 'CLEANUP_IN_PROGRESS');
    await assertProvisionable(job.tenantId);
    job.status = 'PENDING';
    job.attempts = 0;
    job.errorCode = null;
    job.atlasError = null;
    job.nextRetryAt = new Date();
    job.lease = { owner: null, expiresAt: null };
    job.cleanup = { status: 'NONE', step: null, attempts: 0, errorCode: null, requestedAt: null, stepStartedAt: null, nextAttemptAt: null, completedAt: null };
    await job.save();
    await setTenantInfraStatus(job.tenantId, 'PENDING');
    await syncProvisioningLifecycle(job.tenantId, false, 'Provisioning retried');
    await AuditService.record({ actor, action: 'provisioning.job.retried', resourceType: 'ProvisioningJob', resourceId: jobId });
    nudgeWorker();
    return job.toObject();
  }

  /** Super Admin: stop automatic retries and mark the job for manual review. */
  static async markForReview(jobId: string, actor: IAuditLog['actor']) {
    const job = await findJob(jobId);
    if (!ACTIVE_JOB_STATUSES.includes(job.status)) throw ApiError.badRequest('Only active jobs can be marked for review.');
    job.status = 'FAILED_NEEDS_REVIEW';
    job.errorCode = 'MANUAL_REVIEW';
    job.lease = { owner: null, expiresAt: null };
    await job.save();
    await setTenantInfraStatus(job.tenantId, 'FAILED_NEEDS_REVIEW');
    await syncProvisioningLifecycle(job.tenantId, true, 'Provisioning marked for review');
    await AuditService.record({ actor, action: 'provisioning.job.marked_for_review', resourceType: 'ProvisioningJob', resourceId: jobId });
    return job.toObject();
  }

  /** Super Admin: remove a failed job's Atlas resources (runs in the background; see provisioning/cleanup.ts). */
  static cleanup = requestCleanup;

  /** Worker: run a claimed job (see provisioning/runJob.ts). */
  static runJob = runJob;

  /** Worker: run a claimed cleanup (see provisioning/cleanup.ts). */
  static runCleanup = runCleanup;
}
