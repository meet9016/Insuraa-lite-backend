/**
 * Changes a client's lifecycle state (see tenantLifecycle.ts for the states and allowed moves).
 *
 * transition() is the only writer of tenant.lifecycle.state. It is one conditional update
 * ("move to X only if the current state may move to X"), so two concurrent actions (for example the
 * expiry job and a Super Admin extending the trial) can never both apply, and a repeated call is
 * harmless. Every change is appended to lifecycle.history and the audit log.
 *
 * Super Admin actions: suspend, reactivate, extendTrial. Trial start (from provisioning),
 * expiry and retention (from jobs/lifecycle.job.ts) also go through here.
 *
 * Clients created before the lifecycle existed have no `lifecycle`; lifecycleOf() derives their
 * state in memory from the old fields (nothing is written), and `npm run tenants:migrate-lifecycle`
 * stores it. The first transition of such a client stores it as well.
 */
import { ClientSession, Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantConnections } from '../../../core/db/tenantConnections.js';
import { AuditService } from '../audit/audit.service.js';
import { Membership } from '../memberships/membership.model.js';
import { SessionService } from '../sessions/session.service.js';
import { Subscription } from '../billing/subscription.model.js';
import { Tenant, ITenant, TenantEntitlements } from './tenant.model.js';
import { ACCESS_STATES, LifecycleState, NOT_READY_STATES, TenantLifecycle, effectiveState, statesAllowedInto } from './tenantLifecycle.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export type LifecycleActor = { kind: 'user' | 'system' | 'worker'; id?: string | null };

/** Old (pre-lifecycle) fields, read only to derive the state of clients created before it existed. */
type LegacyFields = { status?: string; trial?: { startedAt?: Date; endsAt?: Date; convertedAt?: Date | null }; suspendedReason?: string };

/** The lifecycle as stored, or derived from the old fields for clients created before it existed. */
export const lifecycleOf = (tenant: Partial<Pick<ITenant, 'lifecycle' | 'infra'>> & LegacyFields): TenantLifecycle => {
  if (tenant.lifecycle?.state) return tenant.lifecycle;
  const infra = tenant.infra?.status;
  const trial = tenant.trial ?? {};
  const base = { trialStartedAt: trial.startedAt ?? null, trialEndsAt: trial.endsAt ?? null, convertedAt: trial.convertedAt ?? null };
  if (infra === 'FAILED_NEEDS_REVIEW') return { ...base, state: 'PROVISIONING_FAILED' };
  if (infra && ['NOT_STARTED', 'PENDING', 'PROVISIONING', 'WAITING_CAPACITY'].includes(infra)) return { ...base, state: 'PROVISIONING' };
  switch (tenant.status) {
    case 'active':
    case 'past_due':
      return { ...base, state: 'ACTIVE_PAID' };
    case 'suspended':
    case 'cancelled':
      return { ...base, state: 'SUSPENDED', suspendedReason: tenant.suspendedReason ?? tenant.status };
    case 'expired':
      if (trial.convertedAt) return { ...base, state: 'SUSPENDED', suspendedReason: 'SUBSCRIPTION_EXPIRED' };
      return { ...base, state: 'TRIAL_EXPIRED', retentionEndsAt: retentionEnd(trial.endsAt ?? new Date()) };
    default: {
      const state = effectiveState({ state: 'ACTIVE_TRIAL', trialEndsAt: base.trialEndsAt });
      return state === 'TRIAL_EXPIRED' ? { ...base, state, retentionEndsAt: retentionEnd(base.trialEndsAt!) } : { ...base, state };
    }
  }
};

/** Effective state of a client right now (lifecycle + trial/retention dates). */
export const currentState = (tenant: Parameters<typeof lifecycleOf>[0]): LifecycleState => effectiveState(lifecycleOf(tenant));

export const retentionEnd = (from: Date) => new Date(from.getTime() + env.TRIAL_RETENTION_DAYS * DAY_MS);
export const trialEnd = (from: Date, days = env.TRIAL_DAYS) => new Date(from.getTime() + days * DAY_MS);
/** ACTIVE_TRIAL, or TRIAL_EXPIRING when the end is within TRIAL_EXPIRING_DAYS. */
export const runningTrialState = (endsAt: Date, now = Date.now()): LifecycleState =>
  endsAt.getTime() - now <= env.TRIAL_EXPIRING_DAYS * DAY_MS ? 'TRIAL_EXPIRING' : 'ACTIVE_TRIAL';

export const trialEntitlements = (now = new Date()): TenantEntitlements => ({
  source: 'trial',
  policies: { assigned: env.TRIAL_POLICY_QUOTA, used: 0 },
  aiCredits: { assigned: env.TRIAL_AI_CREDITS, used: 0 },
  assignedAt: now,
});

interface TransitionOptions {
  actor: LifecycleActor;
  reason?: string;
  /** Only move from these states (a subset of what the rules allow). */
  from?: LifecycleState[];
  /** Extra fields to set in the same update (e.g. trial dates). */
  set?: Record<string, unknown>;
  /** Extra conditions on the client, checked in the SAME conditional update (no gap for a race). */
  where?: Record<string, unknown>;
  session?: ClientSession;
  /** Audit action name (default tenant.lifecycle.changed). */
  action?: string;
}

export class TenantLifecycleService {
  /**
   * Moves the client to `to` if its current state allows it (and is in `from`, when given).
   * Returns the updated tenant, or throws 409 INVALID_LIFECYCLE_TRANSITION.
   */
  static async transition(tenantId: Types.ObjectId | string, to: LifecycleState, options: TransitionOptions): Promise<ITenant> {
    const allowed = statesAllowedInto(to).filter((s) => !options.from || options.from.includes(s));
    const now = new Date();
    const apply = async (fromState: LifecycleState | null, filter: Record<string, unknown>) =>
      Tenant.findOneAndUpdate(
        { _id: tenantId, ...(options.where ?? {}), ...filter },
        {
          $set: { 'lifecycle.state': to, 'lifecycle.stateChangedAt': now, ...(options.set ?? {}) },
          $push: { 'lifecycle.history': { $each: [{ from: fromState, to, at: now, actor: { kind: options.actor.kind, id: options.actor.id ?? null }, reason: options.reason ?? null }], $slice: -200 } },
        },
        { returnDocument: 'before', session: options.session, lean: true }
      );

    // Read the current state, then move only if it is still that state (compare-and-set). If another
    // action changed it in between, read again (at most 3 times) and re-check the rules.
    let before = null;
    for (let attempt = 0; attempt < 3 && !before; attempt++) {
      const current = await Tenant.findById(tenantId).select('lifecycle.state').session(options.session ?? null).lean();
      if (!current) throw ApiError.notFound('Client not found.');
      const state = current.lifecycle?.state as LifecycleState | undefined;
      if (!state) {
        // A client created before the lifecycle existed: store its derived lifecycle first.
        const raw = await Tenant.collection.findOne({ _id: new Types.ObjectId(String(tenantId)), 'lifecycle.state': { $exists: false } }, { session: options.session });
        if (raw) {
          const derived = lifecycleOf(raw as never);
          await Tenant.updateOne(
            { _id: tenantId, 'lifecycle.state': { $exists: false } },
            { $set: { lifecycle: { ...derived, stateChangedAt: now, history: [] } } },
            { session: options.session, strict: false }
          );
        }
        continue;
      }
      if (!allowed.includes(state)) break;
      before = await apply(state, { 'lifecycle.state': state });
    }
    if (!before) {
      const current = await Tenant.findById(tenantId).select('lifecycle').session(options.session ?? null).lean();
      if (!current) throw ApiError.notFound('Client not found.');
      throw ApiError.conflict(`This client is ${lifecycleOf(current).state.replace(/_/g, ' ').toLowerCase()} and can't move to ${to.replace(/_/g, ' ').toLowerCase()}.`, 'INVALID_LIFECYCLE_TRANSITION');
    }
    const from = (before.lifecycle?.state ?? null) as LifecycleState | null;
    await AuditService.record(
      {
        actor: { kind: options.actor.kind, id: options.actor.id ?? null },
        action: options.action ?? 'tenant.lifecycle.changed',
        resourceType: 'Tenant',
        resourceId: String(tenantId),
        metadata: { from, to, reason: options.reason ?? null },
      },
      options.session
    );
    const after = await Tenant.findById(tenantId).session(options.session ?? null).lean();
    return after as ITenant;
  }

  /**
   * Ends every session of company users who have no OTHER usable company. A person who also works
   * for an active company keeps that access (their requests to this company are refused anyway).
   */
  static async revokeSessionsOfBlockedCompany(tenantId: Types.ObjectId | string, reason: string): Promise<number> {
    const members = await Membership.find({ tenantId, status: 'active' }).select('userId').lean();
    let revoked = 0;
    for (const { userId } of members) {
      const others = await Membership.find({ userId, status: 'active', tenantId: { $ne: tenantId } }).populate<{ tenantId: ITenant }>('tenantId', 'lifecycle infra status trial').lean();
      const usable = others.some((m) => m.tenantId && [...ACCESS_STATES, ...NOT_READY_STATES].includes(currentState(m.tenantId)));
      if (!usable) revoked += await SessionService.revokeAll(userId, reason);
    }
    await tenantConnections.evict(String(tenantId));
    return revoked;
  }

  // ---------------- Super Admin actions ----------------

  static async suspend(tenantId: string, reason: string | undefined, actor: LifecycleActor) {
    const tenant = await Tenant.findById(tenantId).lean();
    if (!tenant) throw ApiError.notFound('Client not found.');
    const from = currentState(tenant);
    const updated = await TenantLifecycleService.transition(tenantId, 'SUSPENDED', {
      actor,
      reason: reason ?? 'Suspended by Super Admin',
      set: { 'lifecycle.suspendedReason': reason ?? null, 'lifecycle.suspendedFromState': from },
      action: 'tenant.suspended',
    });
    await TenantLifecycleService.revokeSessionsOfBlockedCompany(tenantId, 'TENANT_SUSPENDED');
    return updated;
  }

  /** Back to where the client should be now: paid plan, running trial, expired trial, or provisioning. */
  static async reactivate(tenantId: string, actor: LifecycleActor) {
    const tenant = await Tenant.findById(tenantId).lean();
    if (!tenant) throw ApiError.notFound('Client not found.');
    const lc = lifecycleOf(tenant);
    if (lc.state !== 'SUSPENDED') throw ApiError.conflict('Only a suspended client can be reactivated.', 'INVALID_LIFECYCLE_TRANSITION');
    const set: Record<string, unknown> = { 'lifecycle.suspendedReason': null, 'lifecycle.suspendedFromState': null };
    let to: LifecycleState;
    const liveSubscription = tenant.currentSubscriptionId ? await Subscription.exists({ _id: tenant.currentSubscriptionId, status: { $in: ['active', 'past_due'] } }) : null;
    if (liveSubscription) to = 'ACTIVE_PAID';
    else if (lc.suspendedFromState && NOT_READY_STATES.includes(lc.suspendedFromState)) to = lc.suspendedFromState;
    else if (lc.trialEndsAt && lc.trialEndsAt.getTime() > Date.now()) to = runningTrialState(lc.trialEndsAt);
    else if (lc.trialEndsAt) {
      const retention = lc.retentionEndsAt ?? retentionEnd(lc.trialEndsAt);
      set['lifecycle.retentionEndsAt'] = retention;
      to = retention.getTime() <= Date.now() ? 'CLEANUP_ELIGIBLE' : 'TRIAL_EXPIRED';
    } else to = lc.suspendedFromState ?? 'PROVISIONING';
    return TenantLifecycleService.transition(tenantId, to, { actor, reason: 'Reactivated by Super Admin', set, action: 'tenant.reactivated' });
  }

  /** Adds days to the trial (from today or from the current end, whichever is later). Restores access. */
  static async extendTrial(tenantId: string, days: number, actor: LifecycleActor) {
    const tenant = await Tenant.findById(tenantId).lean();
    if (!tenant) throw ApiError.notFound('Client not found.');
    const lc = lifecycleOf(tenant);
    if (!lc.trialStartedAt) throw ApiError.badRequest('The trial has not started yet: it starts when the workspace is ready.', 'TRIAL_NOT_STARTED');
    const endsAt = new Date(Math.max(Date.now(), lc.trialEndsAt?.getTime() ?? 0) + days * DAY_MS);
    const set: Record<string, unknown> = { 'lifecycle.trialEndsAt': endsAt, 'lifecycle.retentionEndsAt': null, 'lifecycle.expiringNoticeAt': null };
    // A client that never had trial quotas (created before they existed) gets them now.
    if (!tenant.entitlements || tenant.entitlements.source === 'none') set.entitlements = trialEntitlements();
    return TenantLifecycleService.transition(tenantId, runningTrialState(endsAt), {
      actor,
      from: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'TRIAL_EXPIRED', 'CLEANUP_ELIGIBLE'],
      reason: `Trial extended by ${days} day(s)`,
      set,
      action: 'tenant.trial.extended',
    });
  }
}
