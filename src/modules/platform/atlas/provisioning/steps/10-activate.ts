/**
 * Step 10 — ACTIVATE
 * Marks the client's database READY (the only place that does), then moves the client from
 * PROVISIONING to ACTIVE_TRIAL: the trial starts now (TRIAL_DAYS = 7, or the length a Super Admin
 * chose when creating the client) with its policy quota and AI credits.
 * Emails the owner that the workspace is ready (if they have accepted the invitation).
 * Exception: a client still on the shared database (LEGACY_SHARED) becomes READY_TO_MIGRATE
 * instead, so its existing data can be copied first (npm run tenants:migrate).
 */
import { env } from '../../../../../config/env.js';
import { tenantConnections } from '../../../../../core/db/tenantConnections.js';
import * as EmailService from '../../../email/email.service.js';
import { emailDate } from '../../../email/email.config.js';
import { User } from '../../../users/user.model.js';
import { Tenant } from '../../../tenants/tenant.model.js';
import * as TenantLifecycleService from '../../../tenants/tenantLifecycle.service.js';
import { lifecycleOf, runningTrialState, trialEnd, trialEntitlements } from '../../../tenants/tenantLifecycle.service.js';
import { ProvisioningError } from '../errors.js';
import { DONE, JobDoc, StepResult } from '../helpers.js';

export async function activate(job: JobDoc): Promise<StepResult> {
  const tenant = await Tenant.findById(job.tenantId);
  if (!tenant) throw new ProvisioningError('TENANT_MISSING', false);
  const now = new Date();
  const set: Record<string, unknown> = {};
  if (tenant.infra.status === 'LEGACY_SHARED') {
    tenant.set('infra.migration.status', 'READY_TO_MIGRATE');
    set['infra.migration.status'] = 'READY_TO_MIGRATE';
  } else {
    tenant.infra.status = 'READY';
    tenant.infra.readyAt = now;
    Object.assign(set, { 'infra.status': 'READY', 'infra.readyAt': now });
  }
  // Targeted update, not tenant.save(): a client created before the lifecycle existed has no
  // lifecycle.state yet, and a full save would fail validation (TenantLifecycleService stores it on its first move).
  await Tenant.updateOne({ _id: tenant._id }, { $set: set });
  // The trial starts when the workspace is usable (not at registration). A retried step finds
  // the client already ACTIVE_TRIAL and leaves it as it is.
  if (tenant.infra.status === 'READY' && lifecycleOf(tenant.toObject()).state === 'PROVISIONING') {
    const endsAt = trialEnd(now, tenant.lifecycle?.trialDays ?? env.TRIAL_DAYS);
    await TenantLifecycleService.transition(tenant._id, runningTrialState(endsAt, now.getTime()), {
      actor: { kind: 'worker', id: 'provisioning' },
      from: ['PROVISIONING'],
      reason: 'Workspace ready: trial started',
      set: { 'lifecycle.trialStartedAt': now, 'lifecycle.trialEndsAt': endsAt, entitlements: trialEntitlements(now) },
      action: 'tenant.trial.started',
    });
  }
  await tenantConnections.evict(tenant._id.toString());

  if (tenant.ownerUserId && tenant.infra.status === 'READY') {
    const owner = await User.findById(tenant.ownerUserId).select('email').lean();
    const fresh = await Tenant.findById(tenant._id).select('lifecycle.trialEndsAt').lean();
    const trialEndsAt = fresh?.lifecycle?.trialEndsAt;
    if (owner) {
      // One email per workspace, even when this step is retried.
      await EmailService.send({
        template: 'workspace_ready',
        to: owner.email,
        data: { organizationName: tenant.name, trialEndsOn: trialEndsAt ? emailDate(new Date(trialEndsAt)) : '', link: `${env.CLIENT_URL.replace(/\/+$/, '')}/login` },
        related: { type: 'Tenant', id: tenant._id.toString() },
        tenantId: tenant._id,
        dedupeKey: `workspace_ready:${tenant._id.toString()}`,
      });
    }
  }
  return DONE;
}
