/**
 * Runs one provisioning job (called by jobs/provisioning.worker.ts while it holds the job's lease).
 *
 * Goes through the steps in order from where the job stopped, saving the current step each time,
 * so a crash or retry continues instead of starting over. A step can ask to be checked again later
 * (waiting for the cluster): the job is released and picked up on the next poll.
 *
 * When a step fails (see errors.ts):
 *   no capacity      -> WAITING_CAPACITY, retried later, Super Admins emailed (never a paid tier)
 *   retryable error  -> PENDING again after a growing wait (10 s, 20 s, 40 s ... max 15 min),
 *                       up to maxAttempts
 *   anything else    -> FAILED_NEEDS_REVIEW, Super Admins emailed; the client is NOT made READY
 *
 * Before EVERY step the client's lifecycle is read again: a client that may no longer be provisioned
 * (being deleted, deleted, trial over, suspended) stops the job with TENANT_NOT_ELIGIBLE (needs
 * review) before any further Atlas call.
 */
import { Types } from 'mongoose';
import { env } from '../../../../config/env.js';
import * as AuditService from '../../audit/audit.service.js';
import { Tenant } from '../../tenants/tenant.model.js';
import { provisioningBlockReason } from '../../tenants/tenantLifecycle.js';
import { currentState } from '../../tenants/tenantLifecycle.service.js';
import { ProvisioningJob } from '../provisioningJob.model.js';
import { PROVISIONING_STEPS } from '../atlasRegistry.shared.js';
import { classify, ProvisioningError, safeCode } from './errors.js';
import { ACTIVE_JOB_STATUSES, JobDoc, notifySuperAdmins, setTenantInfraStatus, syncProvisioningLifecycle } from './helpers.js';
import { STEPS } from './steps/index.js';

export async function runJob(jobId: Types.ObjectId, stillOwner: () => Promise<boolean>): Promise<void> {
  const job = await ProvisioningJob.findById(jobId);
  if (!job || !ACTIVE_JOB_STATUSES.includes(job.status)) return;
  if (job.status !== 'PROVISIONING') {
    job.status = 'PROVISIONING';
    job.errorCode = null;
    await job.save();
    await setTenantInfraStatus(job.tenantId, 'PROVISIONING');
  }

  try {
    for (let index = job.currentStep ? PROVISIONING_STEPS.indexOf(job.currentStep) : 0; index < PROVISIONING_STEPS.length; index++) {
      const step = PROVISIONING_STEPS[index];
      if (!(await stillOwner())) return; // another worker took over
      const tenant = await Tenant.findById(job.tenantId).select('lifecycle infra status trial').lean();
      if (!tenant) throw new ProvisioningError('TENANT_MISSING', false);
      if (provisioningBlockReason(currentState(tenant))) throw new ProvisioningError('TENANT_NOT_ELIGIBLE', false);
      if (job.currentStep !== step) {
        job.currentStep = step;
        job.stepStartedAt = new Date();
        await job.save();
      }
      const result = await STEPS[step](job);
      if ('waitMs' in result) {
        job.nextRetryAt = new Date(Date.now() + result.waitMs);
        job.lease = { owner: null, expiresAt: null };
        await job.save();
        return;
      }
    }
    job.status = 'COMPLETED';
    job.errorCode = null;
    job.atlasError = null;
    job.nextRetryAt = null;
    job.lease = { owner: null, expiresAt: null };
    await job.save();
    await AuditService.record({ actor: { kind: 'worker', id: 'provisioning' }, action: 'provisioning.job.completed', resourceType: 'ProvisioningJob', resourceId: job._id.toString(), metadata: { tenantId: job.tenantId.toString() } });
  } catch (raw) {
    await handleFailure(job, classify(raw));
  }
}

async function handleFailure(job: JobDoc, error: ProvisioningError) {
  const tenant = await Tenant.findById(job.tenantId).select('name').lean();
  job.lease = { owner: null, expiresAt: null };
  job.errorCode = safeCode(error.code);
  job.atlasError = error.atlas ? { status: error.atlas.status ?? null, code: error.atlas.code || null, operation: error.atlas.operation ?? null } : null;
  if (error.atlas) {
    console.warn(`⚠️ Provisioning step ${job.currentStep} failed: ${job.errorCode} (Atlas ${error.atlas.status ?? '?'} ${error.atlas.code ?? 'no code'} on ${error.atlas.operation ?? 'unknown call'})`);
  }

  if (error.capacity) {
    job.status = 'WAITING_CAPACITY';
    job.nextRetryAt = new Date(Date.now() + env.PROVISIONING_CAPACITY_RETRY_MS);
    await job.save();
    await setTenantInfraStatus(job.tenantId, 'WAITING_CAPACITY');
    await notifySuperAdmins('capacity_waiting', { organizationName: tenant?.name ?? 'a client' }, job._id.toString(), 'waiting', job.tenantId);
  } else if (error.retryable && job.attempts + 1 < job.maxAttempts) {
    job.attempts += 1;
    job.status = 'PENDING';
    job.nextRetryAt = new Date(Date.now() + Math.min(15 * 60_000, env.PROVISIONING_RETRY_BASE_MS * 2 ** (job.attempts - 1)));
    await job.save();
  } else {
    job.attempts += 1;
    job.status = 'FAILED_NEEDS_REVIEW';
    job.nextRetryAt = null;
    await job.save();
    await setTenantInfraStatus(job.tenantId, 'FAILED_NEEDS_REVIEW');
    await syncProvisioningLifecycle(job.tenantId, true, `Provisioning failed: ${job.errorCode}`);
    await notifySuperAdmins('provisioning_failed', { organizationName: tenant?.name ?? 'a client', step: job.currentStep ?? 'n/a', errorCode: job.errorCode ?? 'UNKNOWN' }, job._id.toString(), `attempt-${job.attempts}`, job.tenantId);
  }

  await AuditService.record({
    actor: { kind: 'worker', id: 'provisioning' },
    action: 'provisioning.job.step_failed',
    resourceType: 'ProvisioningJob',
    resourceId: job._id.toString(),
    metadata: { step: job.currentStep, errorCode: job.errorCode, status: job.status, attempts: job.attempts, atlasStatus: job.atlasError?.status ?? null, atlasCode: job.atlasError?.code ?? null, atlasCall: job.atlasError?.operation ?? null },
  });
}
