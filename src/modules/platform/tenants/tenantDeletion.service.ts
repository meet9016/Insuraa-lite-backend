/**
 * Permanent deletion of an expired-trial client. ONLY a Super Admin can start it, nothing in the
 * system deletes a client automatically, and it is refused unless ALL of these hold:
 *   - the client is CLEANUP_ELIGIBLE, AND its retention period is really over: recomputed here from
 *     the trial end date (trialEndsAt + TRIAL_RETENTION_DAYS) and the stored retention end,
 *   - it never converted to a paid plan, has no active/past-due subscription and no payment pending,
 *   - no provisioning or cleanup is running for it,
 *   - a background worker is running to carry the deletion out (fresh heartbeat), so a deletion is
 *     never accepted that nothing would process,
 *   - the Super Admin typed the company name exactly (case-insensitive).
 * The move to DELETION_IN_PROGRESS is ONE conditional update that re-checks the state, the
 * retention dates and "never paid" in the database, so two Super Admins clicking at once start one
 * deletion only, and a plan activated at the same moment wins or loses as a whole. Sessions are
 * ended only after the deletion was accepted.
 *
 * The provisioning worker then runs it in the background (runDeletion), saving progress in
 * tenant.lifecycle.deletion so an interrupted deletion continues where it stopped:
 *   1-6  the client's Atlas project, M0 cluster (its database), database user and Insuraa's
 *        records of them (shared steps, atlasRemoval.ts; ownership verified first)
 *   7    DELETE_SHARED_DATA  a shared-database client's customers/policies/claims/staff profiles
 *                            (deleted through the tenant scope, so only ITS rows can match)
 *   8    REMOVE_ACCESS       memberships, invitations; people whose only company this was lose
 *                            their account, sessions and reset links (others keep theirs). The
 *                            member list is saved first, so an interrupted run still finds them.
 *   9    FINALIZE            DELETED. The client record stays as a small tombstone for audit and
 *                            for the one-trial rule (name, mobile, GST); its address is removed.
 * Temporary errors are retried (up to 8 times); after that, or for a permanent error, it waits for
 * a Super Admin to press "Retry deletion". Every step (started, completed, failed, retried) is in the
 * audit log, shown in Super Admin. A provisioning job of this client that is still active is stopped
 * (or waited for) before anything is removed. Other clients are never touched: every query is
 * limited to this client's id.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { runWithContext } from '../../../core/context/requestContext.js';
import { legacyModels } from '../../../core/db/tenantModels.js';
import { tenantConnections } from '../../../core/db/tenantConnections.js';
import * as AuditService from '../audit/audit.service.js';
import { Membership } from '../memberships/membership.model.js';
import { Invitation } from '../invitations/invitation.model.js';
import { ExtractionJob } from '../extractions/extractionJob.model.js';
import { getDocumentStore } from '../../tenant/policies/policyDocuments.js';
import { User } from '../users/user.model.js';
import { PasswordReset } from '../users/passwordReset.model.js';
import * as CustomerLinkService from '../customerAccounts/customerLink.service.js';
import * as CustomerInvitationService from '../customerAccounts/customerInvitation.service.js';
import { getVaultStore } from '../../tenant/vault/vault.storage.js';
import { removeTenantStorage } from '../storage/storageAccount.service.js';
import * as SessionService from '../sessions/session.service.js';
import { Subscription } from '../billing/subscription.model.js';
import { Payment } from '../billing/payment.model.js';
import { ProvisioningJob } from '../atlas/provisioningJob.model.js';
import * as WorkerHealth from '../workers/workerHealth.js';
import { ACTIVE_CLEANUP_STATUSES, ACTIVE_PROVISIONING_STATUSES } from '../atlas/atlasRegistry.shared.js';
import { classify, safeCode } from '../atlas/provisioning/errors.js';
import { nudgeWorker, stopIdleJobs } from '../atlas/provisioning/helpers.js';
import { REMOVAL_STEPS, RemovalStep, removeAtlasResources } from '../atlas/provisioning/atlasRemoval.js';
import { Tenant, ITenant, DeletionStep } from './tenant.model.js';
import * as TenantLifecycleService from './tenantLifecycle.service.js';
import { lifecycleOf } from './tenantLifecycle.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DELETION_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 8;
const WORKER = { kind: 'worker' as const, id: 'tenant-deletion' };

const isRemovalStep = (step: DeletionStep): step is RemovalStep => (REMOVAL_STEPS as readonly string[]).includes(step);

/** Super Admin: start the permanent deletion (after all checks). Returns the client. */
export const request = async (tenantId: string, confirmName: string, actorId: string): Promise<ITenant> => {
  if (!Types.ObjectId.isValid(tenantId)) throw ApiError.badRequest('Invalid client id.');
  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant) throw ApiError.notFound('Client not found.');
  const lc = lifecycleOf(tenant);
  if (lc.state === 'DELETION_IN_PROGRESS' || lc.state === 'DELETED') throw ApiError.conflict('This client is already being deleted or was deleted.', 'DELETION_ALREADY_STARTED');
  if (lc.state !== 'CLEANUP_ELIGIBLE') {
    throw ApiError.conflict('Only clients whose trial expired and whose retention period is over (cleanup eligible) can be deleted.', 'NOT_CLEANUP_ELIGIBLE');
  }
  // Fresh check of the retention period, from the trial end date (not only the stored state).
  const now = new Date();
  const retentionCutoff = new Date(now.getTime() - env.TRIAL_RETENTION_DAYS * DAY_MS);
  if (!lc.trialEndsAt || lc.trialEndsAt.getTime() > retentionCutoff.getTime() || (lc.retentionEndsAt && lc.retentionEndsAt.getTime() > now.getTime())) {
    throw ApiError.conflict(`The ${env.TRIAL_RETENTION_DAYS}-day retention period after the trial ended is not over yet.`, 'RETENTION_NOT_ENDED');
  }
  if (confirmName.trim().toLowerCase() !== tenant.name.trim().toLowerCase()) throw ApiError.badRequest('Type the company name exactly to confirm the deletion.', 'CONFIRMATION_MISMATCH');
  if (lc.convertedAt || tenant.currentSubscriptionId) throw ApiError.conflict('This client has had a paid plan and is never deleted here.', 'CLIENT_CONVERTED');
  if (await Subscription.exists({ tenantId: tenant._id, status: { $in: ['active', 'past_due'] } })) throw ApiError.conflict('This client has a subscription.', 'CLIENT_CONVERTED');
  if (await Payment.exists({ tenantId: tenant._id, status: 'pending' })) throw ApiError.conflict('A payment for this client is being processed. Try again later.', 'PAYMENT_IN_PROGRESS');
  if (await ProvisioningJob.exists({ tenantId: tenant._id, $or: [{ status: { $in: ACTIVE_PROVISIONING_STATUSES } }, { 'cleanup.status': { $in: ACTIVE_CLEANUP_STATUSES } }] })) {
    throw ApiError.conflict('Provisioning or a cleanup is still running for this client.', 'PROVISIONING_IN_PROGRESS');
  }
  // Only accept what a worker will actually carry out. Checked last, right before the change. (If
  // the worker stops after this check, the accepted deletion is kept in the database and continues
  // as soon as a worker runs again; Super Admin shows that no worker is running.)
  if (!(await WorkerHealth.liveProvisioningWorker())) {
    throw ApiError.serviceUnavailable(
      'Deletion cannot start: no background worker is running to carry it out (it needs RUN_JOBS=true and PROVISIONING_MODE=mock or atlas on a server). Nothing was changed.',
      'DELETION_WORKER_UNAVAILABLE'
    );
  }

  const updated = await TenantLifecycleService.transition(tenant._id, 'DELETION_IN_PROGRESS', {
    actor: { kind: 'user', id: actorId },
    from: ['CLEANUP_ELIGIBLE'],
    // Re-checked inside the same conditional update: retention over, never converted, no plan.
    where: {
      'lifecycle.trialEndsAt': { $lte: retentionCutoff },
      $or: [{ 'lifecycle.retentionEndsAt': null }, { 'lifecycle.retentionEndsAt': { $lte: now } }],
      'lifecycle.convertedAt': null,
      currentSubscriptionId: null,
    },
    reason: 'Permanent deletion confirmed by Super Admin',
    action: 'tenant.deletion.requested',
    set: {
      'lifecycle.deletion': { requestedAt: now, runStartedAt: now, requestedBy: new Types.ObjectId(actorId), step: 'VERIFY_OWNERSHIP', attempts: 0, errorCode: null, nextAttemptAt: now, completedAt: null, lease: { owner: null, expiresAt: null } },
    },
  }).catch((error) => {
    if ((error as { code?: string }).code === 'INVALID_LIFECYCLE_TRANSITION') throw ApiError.conflict('This client is already being deleted.', 'DELETION_ALREADY_STARTED');
    throw error;
  });
  await TenantLifecycleService.revokeSessionsOfBlockedCompany(tenant._id, 'TENANT_DELETION');
  nudgeWorker();
  return updated;
};

/** Super Admin: run a deletion again after it stopped on an error. */
export const retry = async (tenantId: string, actorId: string): Promise<ITenant> => {
  if (!Types.ObjectId.isValid(tenantId)) throw ApiError.badRequest('Invalid client id.');
  const updated = await Tenant.findOneAndUpdate(
    { _id: tenantId, 'lifecycle.state': 'DELETION_IN_PROGRESS', 'lifecycle.deletion.nextAttemptAt': null },
    { $set: { 'lifecycle.deletion.attempts': 0, 'lifecycle.deletion.errorCode': null, 'lifecycle.deletion.nextAttemptAt': new Date(), 'lifecycle.deletion.runStartedAt': new Date(), 'lifecycle.deletion.lease': { owner: null, expiresAt: null } } },
    { returnDocument: 'after' }
  ).lean();
  if (!updated) throw ApiError.conflict('Only a deletion that stopped on an error can be retried.', 'DELETION_NOT_STOPPED');
  await AuditService.record({ actor: { kind: 'user', id: actorId }, action: 'tenant.deletion.retried', resourceType: 'Tenant', resourceId: tenantId });
  nudgeWorker();
  return updated as ITenant;
};

/** Worker: runs a claimed deletion from its saved step. */
export const runDeletion = async (tenantId: Types.ObjectId, stillOwner: () => Promise<boolean>): Promise<void> => {
  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant || tenant.lifecycle?.state !== 'DELETION_IN_PROGRESS' || !tenant.lifecycle.deletion) return;
  const deletion = tenant.lifecycle.deletion;
  let step: DeletionStep = deletion.step ?? 'VERIFY_OWNERSHIP';
  const setStep = async (next: DeletionStep) => {
    const done = step;
    step = next;
    await Tenant.updateOne({ _id: tenantId, 'lifecycle.state': 'DELETION_IN_PROGRESS' }, { $set: { 'lifecycle.deletion.step': next } });
    if (done !== next) await AuditService.record({ actor: WORKER, action: 'tenant.deletion.step_completed', resourceType: 'Tenant', resourceId: tenantId.toString(), metadata: { step: done, next } });
  };
  const release = (set: Record<string, unknown>) =>
    Tenant.updateOne({ _id: tenantId }, { $set: { 'lifecycle.deletion.lease': { owner: null, expiresAt: null }, ...set } });

  try {
    if (isRemovalStep(step)) {
      // A provisioning job of this client that is still active is stopped first (the worker also
      // refuses every further step for a client being deleted); one running right now is waited for.
      const noJobRunning = await stopIdleJobs(tenantId, 'tenant-deletion');
      if (!noJobRunning || (await ProvisioningJob.exists({ tenantId, 'cleanup.status': { $in: ACTIVE_CLEANUP_STATUSES } }))) {
        await release({ 'lifecycle.deletion.nextAttemptAt': new Date(Date.now() + env.PROVISIONING_WORKER_INTERVAL_MS) });
        return;
      }
      const outcome = await removeAtlasResources({
        tenantId,
        step,
        setStep,
        stillOwner,
        // Counted from the current run, not the first request: a retry a day later gets its own
        // time limit (it used to fail at once with CLEANUP_TIMEOUT, before any Atlas call).
        startedAt: deletion.runStartedAt ?? deletion.requestedAt ?? new Date(),
        timeoutMs: DELETION_TIMEOUT_MS,
        includeReadyClient: true,
      });
      if (outcome === 'lost') return;
      if (outcome === 'wait') {
        await release({ 'lifecycle.deletion.nextAttemptAt': new Date(Date.now() + env.PROVISIONING_WORKER_INTERVAL_MS) });
        return;
      }
      await setStep('DELETE_SHARED_DATA');
    }
    if (!(await stillOwner())) return;

    if (step === 'DELETE_SHARED_DATA') {
      if (tenant.infra?.status === 'LEGACY_SHARED') {
        // The tenant scope limits every delete to this client's rows.
        await runWithContext({ tenantId }, async () => {
          const models = legacyModels();
          const scoped = [models.CustomerNote, models.CustomerFile, models.RenewalRecord, models.PremiumReceipt, models.Counter, models.ExtractionDraft, models.CommissionAllocation, models.CommissionPayment, models.Commission, models.Claim, models.Policy, models.Customer, models.StaffProfile] as unknown as { deleteMany(filter: object): Promise<unknown> }[];
          for (const model of scoped) await model.deleteMany({});
        });
      }
      await setStep('REMOVE_ACCESS');
    }
    if (!(await stillOwner())) return;

    if (step === 'REMOVE_ACCESS') {
      // 1. Save who belonged to this client BEFORE removing anything (only once): a run that is
      //    interrupted after the memberships are gone still knows whose accounts to check.
      const members = await Membership.find({ tenantId }).select('userId').lean();
      await Tenant.updateOne({ _id: tenantId, 'lifecycle.state': 'DELETION_IN_PROGRESS', 'lifecycle.deletion.memberUserIds': null }, { $set: { 'lifecycle.deletion.memberUserIds': members.map((x) => x.userId) } });
      const saved = (await Tenant.findById(tenantId).select('lifecycle.deletion.memberUserIds').lean())?.lifecycle?.deletion?.memberUserIds ?? [];
      // A membership added after the list was saved (should not happen: the client is blocked) is included too.
      const memberIds = [...new Map([...saved, ...members.map((x) => x.userId as Types.ObjectId)].map((id) => [id.toString(), id])).values()];
      // 2. Remove this client's memberships and invitations (only this client's).
      await Membership.deleteMany({ tenantId });
      await Invitation.deleteMany({ tenantId });
      // Policy readings: their stored PDFs, then the jobs (temporary files are swept once no job needs them).
      const readings = await ExtractionJob.find({ tenantId, 'storage.reviewDocumentId': { $ne: null } }).select('storage.reviewDocumentId').lean();
      for (const r of readings) await getDocumentStore().remove(tenantId.toString(), r.storage.reviewDocumentId!).catch(() => undefined);
      await ExtractionJob.deleteMany({ tenantId });
      // Insuraa Customer app: this agency's customer links and pending invitations stop working.
      // Customer accounts stay (the person may be a customer of other agencies).
      await CustomerLinkService.revokeAllForTenant(tenantId, 'TENANT_DELETED');
      await CustomerInvitationService.revokePendingFor({ tenantId });
      // The agency's customer document vault files (its records go with the tenant database).
      await getVaultStore().removeTenant(tenantId.toString());
      // Google Drive: the grant is revoked and the agency's Drive records removed. Files already in
      // the agency's own Drive stay there: the agency owns that account.
      await removeTenantStorage(tenantId);
      // 3. Each person: kept if they belong to any other company; otherwise their account goes.
      //    Every part is safe to repeat.
      let accountsRemoved = 0;
      for (const userId of memberIds) {
        if (await Membership.exists({ userId })) continue; // works for another company: keeps the account
        const user = await User.findById(userId).select('isSuperAdmin').lean();
        if (!user || user.isSuperAdmin) continue;
        await SessionService.revokeAll(userId, 'TENANT_DELETED');
        await PasswordReset.deleteMany({ userId });
        await User.deleteOne({ _id: userId, isSuperAdmin: { $ne: true } });
        accountsRemoved++;
      }
      await AuditService.record({ actor: WORKER, action: 'tenant.deletion.access_removed', resourceType: 'Tenant', resourceId: tenantId.toString(), metadata: { members: memberIds.length, accountsRemoved } });
      await setStep('FINALIZE');
    }
    if (!(await stillOwner())) return;

    // FINALIZE: tombstone + DELETED.
    await tenantConnections.evict(tenantId.toString());
    await TenantLifecycleService.transition(tenantId, 'DELETED', {
      actor: WORKER,
      from: ['DELETION_IN_PROGRESS'],
      reason: 'Deletion completed',
      action: 'tenant.deleted',
      set: {
        ownerUserId: null,
        'contact.address': null,
        'settings.logoUrl': null,
        'usage.users': 0,
        'usage.customers': 0,
        'lifecycle.deletion.step': null,
        'lifecycle.deletion.errorCode': null,
        'lifecycle.deletion.nextAttemptAt': null,
        'lifecycle.deletion.completedAt': new Date(),
        'lifecycle.deletion.lease': { owner: null, expiresAt: null },
      },
    });
  } catch (raw) {
    const error = classify(raw);
    const attempts = (deletion.attempts ?? 0) + 1;
    const retry = error.retryable && attempts < MAX_ATTEMPTS;
    await release({
      'lifecycle.deletion.attempts': attempts,
      'lifecycle.deletion.errorCode': safeCode(error.code),
      // No next attempt = stopped: waits for a Super Admin's "Retry deletion".
      'lifecycle.deletion.nextAttemptAt': retry ? new Date(Date.now() + Math.min(15 * 60_000, env.PROVISIONING_RETRY_BASE_MS * 2 ** (attempts - 1))) : null,
    });
    await AuditService.record({ actor: WORKER, action: 'tenant.deletion.step_failed', resourceType: 'Tenant', resourceId: tenantId.toString(), metadata: { step, errorCode: safeCode(error.code), attempts, willRetry: retry, ...(error.atlas ? { atlas: error.atlas } : {}) } });
  }
};
