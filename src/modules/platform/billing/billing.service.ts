/**
 * Subscription and payment logic.
 *
 * activatePlan: the only way a tenant moves onto a paid plan (super admin manual payment
 * today, payment webhook later). It runs in one transaction, ignores a repeated gateway
 * payment id, freezes a plan snapshot and copies plan limits to the tenant.
 * Also: billing history per tenant, and the overview shown on the client's billing page.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { withTransaction } from '../../../core/db/transaction.js';
import { Tenant } from '../tenants/tenant.model.js';
import { Plan } from '../plans/plan.model.js';
import { Subscription, ISubscription } from './subscription.model.js';
import { Payment } from './payment.model.js';
import { ITenant } from '../tenants/tenant.model.js';
import * as TenantService from '../tenants/tenant.service.js';
import * as PlanService from '../plans/plan.service.js';
import { statesAllowedInto } from '../tenants/tenantLifecycle.js';
import * as TenantLifecycleService from '../tenants/tenantLifecycle.service.js';
import { lifecycleOf } from '../tenants/tenantLifecycle.service.js';
import * as PolicyCredits from '../extractions/policyCredits.service.js';
import * as AuditService from '../audit/audit.service.js';

const addInterval = (from: Date, interval: 'month' | 'year', count = 1): Date => {
  const d = new Date(from);
  if (interval === 'month') d.setUTCMonth(d.getUTCMonth() + count);
  else d.setUTCFullYear(d.getUTCFullYear() + count);
  return d;
};

export interface ActivatePlanInput {
  tenantId: Types.ObjectId | string;
  planId: Types.ObjectId | string;
  gateway: 'manual' | 'razorpay' | 'stripe';
  /** Number of billing periods paid for (manual payments). */
  periods?: number;
  gatewaySubscriptionId?: string;
  payment?: {
    amountInPaise: number;
    gatewayPaymentId?: string;
    gatewayOrderId?: string;
    note?: string;
  };
  actorId?: Types.ObjectId | null;
}

/**
 * Puts a tenant on a paid plan. Called by the payment webhook (after verifying it)
 * or by the super admin for manual/offline payments. Never call it from frontend input alone.
 *
 * The SAME client, project and database continue: the lifecycle moves to ACTIVE_PAID (from a
 * trial, an expired trial in retention, or a suspension), plan and limits change, nothing is
 * created or copied. Refused while the workspace is being prepared or deleted.
 *
 * Policy credits: the plan's credits for one period x the periods paid (null on the plan =
 * unlimited) become the company's pool for this subscription, used from 0 (a new credit year);
 * agents keep their allocations when they fit (PolicyCredits.startPeriod). Plans don't limit
 * customers any more (limits.maxCustomers = null). The policy count allowance stays unlimited.
 */
export const activatePlan = async (input: ActivatePlanInput): Promise<ISubscription> => {
  return withTransaction(async (session) => {
    const tenant = await Tenant.findById(input.tenantId).session(session);
    if (!tenant) throw ApiError.notFound('Client not found.');
    const state = lifecycleOf(tenant.toObject()).state;
    if (!statesAllowedInto('ACTIVE_PAID').includes(state)) {
      throw ApiError.conflict(`A plan can't be activated while the client is ${state.replace(/_/g, ' ').toLowerCase()}.`, 'INVALID_LIFECYCLE_TRANSITION');
    }

    const plan = await Plan.findById(input.planId).session(session);
    if (!plan || !plan.isActive) throw ApiError.badRequest('Plan not found or inactive.');

    // Idempotency: the same gateway payment must not activate twice.
    if (input.payment?.gatewayPaymentId) {
      const seen = await Payment.exists({ gatewayPaymentId: input.payment.gatewayPaymentId }).session(session);
      if (seen) {
        const current = await Subscription.findById(tenant.currentSubscriptionId).session(session);
        if (current) return current;
      }
    }

    const now = new Date();
    const periods = input.periods ?? 1;
    const credits = plan.limits?.policyCredits ?? null;
    const policyCredits = credits === null ? null : credits * periods;
    await Subscription.updateMany(
      { tenantId: tenant._id, status: { $in: ['active', 'past_due'] } },
      { $set: { status: 'cancelled', cancelledAt: now } },
      { session }
    );

    const [subscription] = await Subscription.create(
      [
        {
          tenantId: tenant._id,
          planId: plan._id,
          planSnapshot: {
            code: plan.code,
            name: plan.name,
            priceInPaise: plan.priceInPaise,
            currency: plan.currency,
            interval: plan.interval,
            limits: plan.limits,
            features: plan.features,
          },
          status: 'active',
          policyCredits,
          currentPeriodStart: now,
          currentPeriodEnd: addInterval(now, plan.interval, periods),
          gateway: input.gateway,
          gatewaySubscriptionId: input.gatewaySubscriptionId,
          createdBy: input.actorId ?? null,
        },
      ],
      { session }
    );

    if (input.payment) {
      await Payment.create(
        [
          {
            tenantId: tenant._id,
            subscriptionId: subscription._id,
            amountInPaise: input.payment.amountInPaise,
            currency: plan.currency,
            status: 'paid',
            gateway: input.gateway,
            gatewayPaymentId: input.payment.gatewayPaymentId,
            gatewayOrderId: input.payment.gatewayOrderId,
            note: input.payment.note,
            paidAt: now,
            createdBy: input.actorId ?? null,
          },
        ],
        { session }
      );
    }

    tenant.currentPlanId = plan._id;
    tenant.currentSubscriptionId = subscription._id;
    tenant.limits = { maxUsers: plan.limits.maxUsers ?? null, maxCustomers: null };
    const creditFields = await PolicyCredits.startPeriod(tenant._id, policyCredits, session);
    // Targeted update, not tenant.save(): a client created before the lifecycle existed has no
    // lifecycle.state yet, and a full save would fail validation (TenantLifecycleService stores it on its first move).
    await Tenant.updateOne({ _id: tenant._id }, { $set: { currentPlanId: tenant.currentPlanId, currentSubscriptionId: tenant.currentSubscriptionId, limits: tenant.limits } }, { session });
    await TenantLifecycleService.transition(tenant._id, 'ACTIVE_PAID', {
      actor: input.actorId ? { kind: 'user', id: input.actorId.toString() } : { kind: 'system', id: `billing-${input.gateway}` },
      reason: `Plan ${plan.code} activated`,
      session,
      set: {
        'lifecycle.convertedAt': lifecycleOf(tenant.toObject()).convertedAt ?? now,
        'lifecycle.retentionEndsAt': null,
        'lifecycle.suspendedReason': null,
        'lifecycle.suspendedFromState': null,
        'entitlements.source': 'subscription',
        'entitlements.policies.assigned': null,
        ...creditFields,
        'entitlements.assignedAt': now,
      },
      action: 'tenant.plan.activated',
    });

    return subscription;
  });
};

/** Billing periods a subscription covers (e.g. 12 months on a yearly plan = 1). */
const periodsOf = (s: Pick<ISubscription, 'currentPeriodStart' | 'currentPeriodEnd' | 'planSnapshot'>) => {
  const a = new Date(s.currentPeriodStart);
  const b = new Date(s.currentPeriodEnd);
  const months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  return Math.max(1, Math.round(s.planSnapshot?.interval === 'year' ? months / 12 : months));
};

/**
 * Gives the plan's CURRENT policy credits to the clients already on it (their active subscription
 * is for this plan): plan credits x the periods they paid for, for the period they are in. What
 * they used is kept. Used after a plan's credits are set or changed (older plans had none, so
 * their clients had unlimited uploads). Without `apply` it only reports what would change.
 */
export const applyPlanCredits = async (planId: Types.ObjectId | string, options: { apply: boolean; actorId?: Types.ObjectId | null }) => {
  const plan = await Plan.findById(planId).lean();
  if (!plan) throw ApiError.notFound('Plan not found.');
  const credits = plan.limits?.policyCredits ?? null;
  const subscriptions = await Subscription.find({ planId: plan._id, status: { $in: ['active', 'past_due'] } }).lean();
  const tenants = await Tenant.find({ _id: { $in: subscriptions.map((s) => s.tenantId) } }).select('name currentSubscriptionId entitlements').lean();
  const byId = new Map(tenants.map((t) => [t._id.toString(), t]));
  const clients: { tenantId: string; name: string; before: number | null; after: number | null; used: number }[] = [];
  for (const sub of subscriptions) {
    const tenant = byId.get(sub.tenantId.toString());
    if (!tenant || String(tenant.currentSubscriptionId) !== sub._id.toString()) continue;
    const after = credits === null ? null : credits * periodsOf(sub);
    const before = tenant.entitlements?.aiCredits?.assigned ?? null;
    clients.push({ tenantId: tenant._id.toString(), name: tenant.name, before, after, used: tenant.entitlements?.aiCredits?.used ?? 0 });
    if (!options.apply || before === after) continue;
    await withTransaction(async (session) => {
      await Subscription.updateOne({ _id: sub._id }, { $set: { policyCredits: after } }, { session });
      await PolicyCredits.setTotal(tenant._id, after, session);
      await AuditService.record(
        { actor: options.actorId ? { kind: 'user', id: options.actorId.toString() } : { kind: 'system', id: 'plan-credits' }, action: 'tenant.credits.plan_applied', resourceType: 'Tenant', resourceId: tenant._id.toString(), metadata: { planId: plan._id.toString(), from: before, to: after } },
        session
      );
    });
  }
  return { plan: { id: plan._id.toString(), name: plan.name, policyCredits: credits }, applied: options.apply, clients };
};

export const listForTenant = async (tenantId: Types.ObjectId | string) => {
  const [subscriptions, payments] = await Promise.all([
    Subscription.find({ tenantId }).sort({ createdAt: -1 }).limit(50).lean(),
    Payment.find({ tenantId }).sort({ createdAt: -1 }).limit(50).lean(),
  ]);
  return { subscriptions, payments };
};

/** What the client's billing page shows: their status, current subscription and plans to choose from. */
export const getOverview = async (tenant: ITenant) => {
  const [plans, currentSubscription] = await Promise.all([
    PlanService.listPublic(),
    tenant.currentSubscriptionId ? Subscription.findById(tenant.currentSubscriptionId).lean() : null,
  ]);
  return { tenant: TenantService.toPublic(tenant), currentSubscription, plans };
};
