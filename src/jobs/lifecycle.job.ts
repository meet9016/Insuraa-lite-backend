/**
 * Lifecycle job: moves clients through their trial and retention dates, every
 * LIFECYCLE_JOB_INTERVAL_MS (5 minutes by default), whether or not anyone is logged in.
 * Started from server.ts when RUN_JOBS=true. Safe to run on several servers and to run twice:
 * every move is a conditional update (TenantLifecycleService.transition), so only one run applies
 * it and only that run sends the emails.
 *
 *  1. ACTIVE_TRIAL     -> TRIAL_EXPIRING    TRIAL_EXPIRING_DAYS before the end; company admins emailed
 *  2. trial ended      -> TRIAL_EXPIRED     company blocked, sessions ended, retention clock starts
 *                                           (TRIAL_RETENTION_DAYS); company admins + Super Admins emailed
 *  3. retention over   -> CLEANUP_ELIGIBLE  Super Admins emailed. NOTHING IS DELETED here or anywhere
 *                                           else without a Super Admin's typed confirmation.
 *  4. paid plans: period over -> subscription past_due (still usable, 7-day grace; company admins
 *     emailed); grace over -> subscription expired and the client SUSPENDED (SUBSCRIPTION_EXPIRED;
 *     company admins emailed).
 * Every email carries a dedupe key built from the event (tenant + date), so even a repeated run
 * can never email the same event twice.
 *  0. (first) a completed registration whose provisioning request failed (company PROVISIONING with
 *     no job for over a minute): the same provisioning is requested again (idempotent: one job per
 *     company). The company stays blocked ("being prepared") until provisioning finishes.
 * Clients created before the lifecycle existed are reported (run `npm run tenants:migrate-lifecycle`).
 */
import { Types } from 'mongoose';
import { env } from '../config/env.js';
import { describeError } from '../config/redact.js';
import { runAsPlatform } from '../core/context/requestContext.js';
import { Tenant, ITenant } from '../modules/platform/tenants/tenant.model.js';
import { Subscription } from '../modules/platform/billing/subscription.model.js';
import { Membership } from '../modules/platform/memberships/membership.model.js';
import { User } from '../modules/platform/users/user.model.js';
import * as EmailService from '../modules/platform/email/email.service.js';
import { EmailTemplate } from '../modules/platform/email/email.registry.js';
import { emailDate } from '../modules/platform/email/email.config.js';
import { LifecycleState } from '../modules/platform/tenants/tenantLifecycle.js';
import * as TenantLifecycleService from '../modules/platform/tenants/tenantLifecycle.service.js';
import { retentionEnd } from '../modules/platform/tenants/tenantLifecycle.service.js';
import { Registration } from '../modules/platform/registrations/registration.model.js';
import { ProvisioningJob } from '../modules/platform/atlas/provisioningJob.model.js';
import * as ProvisioningService from '../modules/platform/atlas/provisioning.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_DAYS = 7;
const BATCH = 500;
const WORKER = { kind: 'worker' as const, id: 'lifecycle-job' };

export interface LifecycleJobResult {
  provisioningRequested: number;
  expiring: number;
  expired: number;
  cleanupEligible: number;
  suspendedForNonPayment: number;
  withoutLifecycle: number;
}

const contact = () => env.SUPPORT_CONTACT ?? 'Insuraa support';
const dateText = (d: Date) => emailDate(d);

/** Emails of the company's owner and admins (active memberships, active users). */
const companyAdminEmails = async (tenantId: Types.ObjectId): Promise<string[]> => {
  const members = await Membership.find({ tenantId, status: 'active', role: { $in: ['owner', 'admin'] } }).select('userId').lean();
  const users = await User.find({ _id: { $in: members.map((m) => m.userId) }, status: 'active' }).select('email').lean();
  return users.map((u) => u.email);
};
const superAdminEmails = async (): Promise<string[]> => (await User.find({ isSuperAdmin: true, status: 'active' }).select('email').lean()).map((u) => u.email);

/** `event` identifies the occurrence (e.g. the trial end date): one email per event and address. */
const sendAll = async (to: string[], template: EmailTemplate, data: Record<string, string | number>, tenantId: Types.ObjectId, event: string) => {
  for (const address of to) {
    await EmailService.send({ template, to: address, data, related: { type: 'Tenant', id: tenantId.toString() }, tenantId, dedupeKey: `${template}:${tenantId.toString()}:${event}:${address}` });
  }
};

/** Moves one client; a concurrent change (e.g. a Super Admin extended the trial) is not an error. */
const move = async (tenantId: Types.ObjectId, to: LifecycleState, from: LifecycleState[], reason: string, set?: Record<string, unknown>): Promise<boolean> => {
  try {
    await TenantLifecycleService.transition(tenantId, to, { actor: WORKER, from, reason, set });
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === 'INVALID_LIFECYCLE_TRANSITION') return false;
    throw error;
  }
};

export const runLifecycleJob = async (now = new Date()): Promise<LifecycleJobResult> =>
  runAsPlatform(async () => {
    const result: LifecycleJobResult = { provisioningRequested: 0, expiring: 0, expired: 0, cleanupEligible: 0, suspendedForNonPayment: 0, withoutLifecycle: 0 };
    const superAdmins = await superAdminEmails();
    const adminLink = `${env.SUPERADMIN_CLIENT_URL.replace(/\/+$/, '')}/tenants`;
    const appLink = `${env.CLIENT_URL.replace(/\/+$/, '')}/login`;

    // 0. Registrations whose provisioning request failed right after completing.
    if (env.PROVISIONING_MODE !== 'off') {
      const waiting = await Tenant.find({ origin: 'registration', 'lifecycle.state': 'PROVISIONING', 'infra.status': 'NOT_STARTED', createdAt: { $lte: new Date(now.getTime() - 60_000) } })
        .select('_id')
        .limit(BATCH)
        .lean();
      for (const t of waiting) {
        if (await ProvisioningJob.exists({ tenantId: t._id })) continue;
        const registration = await Registration.findOne({ tenantId: t._id, status: 'COMPLETED' }).select('_id').lean();
        if (!registration) continue;
        try {
          const { created } = await ProvisioningService.requestProvisioning(t._id, { kind: 'system', id: `registration:${registration._id.toString()}` });
          if (created) result.provisioningRequested++;
        } catch (error) {
          console.error(`Provisioning request for client ${t._id.toString()} failed again: ${describeError(error)}`);
        }
      }
    }

    // 1. Trial ends soon.
    const soon = await Tenant.find({ 'lifecycle.state': 'ACTIVE_TRIAL', 'lifecycle.trialEndsAt': { $gt: now, $lte: new Date(now.getTime() + env.TRIAL_EXPIRING_DAYS * DAY_MS) } })
      .select('name lifecycle.trialEndsAt')
      .limit(BATCH)
      .lean();
    for (const t of soon) {
      if (!(await move(t._id, 'TRIAL_EXPIRING', ['ACTIVE_TRIAL'], 'Trial ends soon', { 'lifecycle.expiringNoticeAt': now }))) continue;
      result.expiring++;
      const daysLeft = Math.max(0, Math.ceil((t.lifecycle.trialEndsAt!.getTime() - now.getTime()) / DAY_MS));
      await sendAll(await companyAdminEmails(t._id), 'trial_reminder', { organizationName: t.name, daysLeft, trialEndsOn: dateText(t.lifecycle.trialEndsAt!), contact: contact(), link: appLink }, t._id, String(t.lifecycle.trialEndsAt!.getTime()));
    }

    // 2. Trial over: block the whole company, keep its data, start the retention clock.
    const ended = await Tenant.find({ 'lifecycle.state': { $in: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING'] }, 'lifecycle.trialEndsAt': { $lte: now } })
      .select('name lifecycle.trialEndsAt')
      .limit(BATCH)
      .lean();
    for (const t of ended) {
      const retentionEndsAt = retentionEnd(t.lifecycle.trialEndsAt!);
      if (!(await move(t._id, 'TRIAL_EXPIRED', ['ACTIVE_TRIAL', 'TRIAL_EXPIRING'], 'Trial ended', { 'lifecycle.retentionEndsAt': retentionEndsAt }))) continue;
      result.expired++;
      await TenantLifecycleService.revokeSessionsOfBlockedCompany(t._id, 'TENANT_TRIAL_EXPIRED');
      const event = String(t.lifecycle.trialEndsAt!.getTime());
      await sendAll(await companyAdminEmails(t._id), 'trial_expired', { organizationName: t.name, retentionEndsOn: dateText(retentionEndsAt), contact: contact() }, t._id, event);
      await sendAll(superAdmins, 'trial_expired_admin', { organizationName: t.name, retentionEndsOn: dateText(retentionEndsAt), link: adminLink }, t._id, event);
    }

    // 3. Retention over: eligible for cleanup (a Super Admin decides; nothing is deleted here).
    const retained = await Tenant.find({ 'lifecycle.state': 'TRIAL_EXPIRED', 'lifecycle.retentionEndsAt': { $lte: now } }).select('name lifecycle.retentionEndsAt').limit(BATCH).lean();
    for (const t of retained) {
      if (!(await move(t._id, 'CLEANUP_ELIGIBLE', ['TRIAL_EXPIRED'], 'Retention period over'))) continue;
      result.cleanupEligible++;
      await sendAll(superAdmins, 'cleanup_eligible', { organizationName: t.name, link: adminLink }, t._id, String(t.lifecycle.retentionEndsAt?.getTime() ?? 0));
    }

    // 4. Paid plans.
    // Period over: past_due (conditional per subscription, so only one run emails it).
    const lapsed = await Subscription.find({ status: 'active', currentPeriodEnd: { $lt: now } }).select('_id tenantId currentPeriodEnd').limit(BATCH).lean();
    for (const sub of lapsed) {
      const changed = await Subscription.updateOne({ _id: sub._id, status: 'active' }, { $set: { status: 'past_due' } });
      if (changed.modifiedCount !== 1) continue;
      const t = await Tenant.findById(sub.tenantId).select('name').lean();
      if (!t) continue;
      const graceEndsAt = new Date(sub.currentPeriodEnd.getTime() + GRACE_DAYS * DAY_MS);
      await sendAll(await companyAdminEmails(sub.tenantId), 'subscription_past_due', { organizationName: t.name, periodEndedOn: dateText(sub.currentPeriodEnd), graceEndsOn: dateText(graceEndsAt), contact: contact(), link: appLink }, sub.tenantId, `${sub._id.toString()}:${sub.currentPeriodEnd.getTime()}`);
    }
    const graceCutoff = new Date(now.getTime() - GRACE_DAYS * DAY_MS);
    const overdue = await Subscription.find({ status: 'past_due', currentPeriodEnd: { $lt: graceCutoff } }).select('_id tenantId currentPeriodEnd').limit(BATCH).lean();
    for (const sub of overdue) {
      await Subscription.updateOne({ _id: sub._id, status: 'past_due' }, { $set: { status: 'expired' } });
      const moved = await move(sub.tenantId, 'SUSPENDED', ['ACTIVE_PAID'], 'Paid plan expired', {
        'lifecycle.suspendedReason': 'SUBSCRIPTION_EXPIRED',
        'lifecycle.suspendedFromState': 'ACTIVE_PAID',
      });
      if (moved) {
        result.suspendedForNonPayment++;
        await TenantLifecycleService.revokeSessionsOfBlockedCompany(sub.tenantId, 'TENANT_SUBSCRIPTION_EXPIRED');
        const t = await Tenant.findById(sub.tenantId).select('name').lean();
        if (t) await sendAll(await companyAdminEmails(sub.tenantId), 'subscription_suspended', { organizationName: t.name, contact: contact() }, sub.tenantId, `${sub._id.toString()}:${sub.currentPeriodEnd.getTime()}`);
      }
    }

    result.withoutLifecycle = await Tenant.countDocuments({ 'lifecycle.state': { $exists: false } } as Partial<ITenant>);
    if (result.withoutLifecycle > 0) {
      console.warn(`⚠️ ${result.withoutLifecycle} client(s) have no stored lifecycle yet (derived in memory). Run: npm run tenants:migrate-lifecycle`);
    }
    return result;
  });

/** Runs once at startup, then every LIFECYCLE_JOB_INTERVAL_MS. */
export const startLifecycleJob = (): NodeJS.Timeout => {
  const run = () =>
    runLifecycleJob().catch((error) => console.error(`Lifecycle job failed: ${describeError(error)}`));
  void run();
  const timer = setInterval(run, env.LIFECYCLE_JOB_INTERVAL_MS);
  timer.unref();
  return timer;
};
