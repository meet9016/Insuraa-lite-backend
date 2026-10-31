/**
 * The client (tenant) lifecycle: one state per client, stored in tenant.lifecycle.state. It is the
 * ONLY source of truth for whether a company may use Insuraa. Pure rules here; changes are made only
 * through TenantLifecycleService (tenantLifecycle.service.ts), which enforces TRANSITIONS.
 *
 *   PROVISIONING ──► ACTIVE_TRIAL ──► TRIAL_EXPIRING ──► TRIAL_EXPIRED ──► CLEANUP_ELIGIBLE
 *        │              (2 days left)        (trial over; data kept     (retention over; waits
 *        ▼                                    during retention)          for a Super Admin)
 *   PROVISIONING_FAILED                                                        │ Super Admin confirms
 *                                                                              ▼
 *                                                    DELETION_IN_PROGRESS ──► DELETED
 *   ACTIVE_PAID: a plan is active (manual today, online payment later).
 *   SUSPENDED:   blocked by a Super Admin (or a paid plan that lapsed past its grace period).
 *
 * Access (every company user, every request): only ACTIVE_TRIAL, TRIAL_EXPIRING and ACTIVE_PAID.
 * The trial end date is also checked on every request, so access stops at the exact moment the
 * trial ends even before the background job records TRIAL_EXPIRED.
 */
import { ApiError } from '../../../core/http/apiError.js';

export const LIFECYCLE_STATES = [
  'PROVISIONING',
  'PROVISIONING_FAILED',
  'ACTIVE_TRIAL',
  'TRIAL_EXPIRING',
  'TRIAL_EXPIRED',
  'CLEANUP_ELIGIBLE',
  'DELETION_IN_PROGRESS',
  'DELETED',
  'ACTIVE_PAID',
  'SUSPENDED',
] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

/**
 * Allowed moves. Anything else is refused (INVALID_LIFECYCLE_TRANSITION). A move to the same state
 * is allowed only where it means "extend" (trial) or "renew" (paid plan).
 */
export const TRANSITIONS: Record<LifecycleState, readonly LifecycleState[]> = {
  PROVISIONING: ['ACTIVE_TRIAL', 'PROVISIONING_FAILED', 'SUSPENDED'],
  PROVISIONING_FAILED: ['PROVISIONING', 'SUSPENDED'],
  ACTIVE_TRIAL: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'TRIAL_EXPIRED', 'ACTIVE_PAID', 'SUSPENDED'],
  TRIAL_EXPIRING: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'TRIAL_EXPIRED', 'ACTIVE_PAID', 'SUSPENDED'],
  TRIAL_EXPIRED: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'CLEANUP_ELIGIBLE', 'ACTIVE_PAID', 'SUSPENDED'],
  CLEANUP_ELIGIBLE: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'ACTIVE_PAID', 'DELETION_IN_PROGRESS', 'SUSPENDED'],
  DELETION_IN_PROGRESS: ['DELETED'],
  DELETED: [],
  ACTIVE_PAID: ['ACTIVE_PAID', 'SUSPENDED'],
  SUSPENDED: ['PROVISIONING', 'PROVISIONING_FAILED', 'ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'TRIAL_EXPIRED', 'CLEANUP_ELIGIBLE', 'ACTIVE_PAID'],
};

export const canTransition = (from: LifecycleState, to: LifecycleState) => TRANSITIONS[from].includes(to);
/** States that may move to `to`. */
export const statesAllowedInto = (to: LifecycleState): LifecycleState[] => LIFECYCLE_STATES.filter((s) => canTransition(s, to));

/** Company users may work only in these states. */
export const ACCESS_STATES: readonly LifecycleState[] = ['ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'ACTIVE_PAID'];
/** The workspace is not ready yet: users may see the "being prepared" screen, nothing else. */
export const NOT_READY_STATES: readonly LifecycleState[] = ['PROVISIONING', 'PROVISIONING_FAILED'];
/** Hidden everywhere in the client app (the company is being or has been removed). */
export const CLOSED_STATES: readonly LifecycleState[] = ['DELETION_IN_PROGRESS', 'DELETED'];
/** The trial is over: the company is blocked, its data kept until a Super Admin decides. */
export const TRIAL_OVER_STATES: readonly LifecycleState[] = ['TRIAL_EXPIRED', 'CLEANUP_ELIGIBLE'];
/**
 * States in which a client may get (or keep building) its own Atlas project and database: still
 * being prepared, or usable. Never a client that is being deleted or was deleted, whose trial is
 * over, or that is suspended (extend the trial, activate a plan or reactivate it first).
 */
export const PROVISIONABLE_STATES: readonly LifecycleState[] = [...NOT_READY_STATES, ...ACCESS_STATES];

/** Why a client in `state` must not be provisioned, or null when it may be. */
export const provisioningBlockReason = (state: LifecycleState): string | null => {
  if (PROVISIONABLE_STATES.includes(state)) return null;
  if (CLOSED_STATES.includes(state)) return 'This client is being deleted or was deleted. It can never be provisioned again.';
  if (TRIAL_OVER_STATES.includes(state)) return "This client's trial is over. Extend the trial or activate a plan before provisioning.";
  return 'This client is suspended. Reactivate it before provisioning.';
};

export interface TenantLifecycle {
  state: LifecycleState;
  stateChangedAt?: Date | null;
  trialStartedAt?: Date | null;
  trialEndsAt?: Date | null;
  /** Trial length chosen when the client was created (Super Admin); used when the trial starts. */
  trialDays?: number | null;
  /** Set when the trial expires: end of the data-retention period. */
  retentionEndsAt?: Date | null;
  /** When the client first moved to a paid plan. */
  convertedAt?: Date | null;
  suspendedReason?: string | null;
  /** The state to return to when a Super Admin reactivates a suspended client. */
  suspendedFromState?: LifecycleState | null;
  /** When the "trial ends soon" email was sent (once per trial period). */
  expiringNoticeAt?: Date | null;
  history?: { from: LifecycleState | null; to: LifecycleState; at: Date; actor: { kind: string; id?: string | null }; reason?: string | null }[];
}

/**
 * The state to act on right now. A running trial whose end date has passed counts as TRIAL_EXPIRED
 * even before the job records it; a retention period that has passed counts as CLEANUP_ELIGIBLE.
 */
export const effectiveState = (lc: Pick<TenantLifecycle, 'state' | 'trialEndsAt' | 'retentionEndsAt'>, now = Date.now()): LifecycleState => {
  if ((lc.state === 'ACTIVE_TRIAL' || lc.state === 'TRIAL_EXPIRING') && lc.trialEndsAt && lc.trialEndsAt.getTime() <= now) return 'TRIAL_EXPIRED';
  if (lc.state === 'TRIAL_EXPIRED' && lc.retentionEndsAt && lc.retentionEndsAt.getTime() <= now) return 'CLEANUP_ELIGIBLE';
  return lc.state;
};

const DAY_MS = 24 * 60 * 60 * 1000;

export const trialDaysLeft = (lc: Pick<TenantLifecycle, 'state' | 'trialEndsAt' | 'retentionEndsAt'>, now = Date.now()): number | null => {
  const state = effectiveState(lc, now);
  if ((state !== 'ACTIVE_TRIAL' && state !== 'TRIAL_EXPIRING') || !lc.trialEndsAt) return null;
  return Math.max(0, Math.ceil((lc.trialEndsAt.getTime() - now) / DAY_MS));
};

/**
 * Throws the error a company user should see when this state does not allow access.
 * `allowNotReady` lets the client app show the "workspace being prepared" screen (/me only).
 */
export const assertAccess = (state: LifecycleState, options: { allowNotReady?: boolean; supportContact?: string } = {}): void => {
  if (ACCESS_STATES.includes(state)) return;
  const contact = options.supportContact ? ` Contact ${options.supportContact} to continue.` : ' Contact Insuraa support to continue.';
  if (NOT_READY_STATES.includes(state)) {
    if (options.allowNotReady) return;
    if (state === 'PROVISIONING_FAILED') throw ApiError.serviceUnavailable('Your workspace could not be prepared. Our team has been notified.', 'WORKSPACE_PROVISIONING_FAILED');
    throw ApiError.serviceUnavailable('Your workspace is still being prepared. This usually takes a few minutes.', 'WORKSPACE_PREPARING');
  }
  if (TRIAL_OVER_STATES.includes(state)) throw new ApiError(402, `Your free trial has ended, so access to this company is paused. Your data is kept for now.${contact}`, undefined, 'TRIAL_EXPIRED');
  if (state === 'SUSPENDED') throw ApiError.forbidden(`This company's account is suspended.${contact}`, 'ACCOUNT_SUSPENDED');
  throw ApiError.forbidden('This company account has been closed.', 'ACCOUNT_CLOSED');
};
