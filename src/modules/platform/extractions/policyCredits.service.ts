/**
 * Policy credits: the ONE place where the company's credit pool and its agents' allocations change.
 * One credit = one policy PDF uploaded and read by the AI (ExtractionService.submit); a reading that
 * fails on our side is refunded (credits.ts refundJob), so it never costs a credit for good.
 *
 * Where the numbers live (platform DB, so one transaction covers both):
 *   tenant.entitlements.aiCredits   assigned  the plan's credits for the period (null = unlimited)
 *                                   used      everything used this period (company users + agents)
 *                                   allocated sum of the agents' allocations
 *                                   agentUsed what agents used of their allocations
 *   membership.policyCredits        allocated / used, per agent (role 'agent')
 *
 * The rule that is never broken: companyUsed + allocated <= assigned, where companyUsed = used -
 * agentUsed. So agents' allocations are part of the plan, never extra, and what is reserved for an
 * agent can't be used by someone else:
 *   - an agent's upload: membership used + 1 <= allocated (conditional update), then the pool's
 *     used + 1 and agentUsed + 1 (the agent's reservation already holds the credit);
 *   - a company user's upload: used + 1 + (allocated - agentUsed) <= assigned;
 *   - allocating: companyUsed + allocated + change <= assigned, and never below what the agent used.
 * Every check is part of the update itself (no read-then-write), so parallel uploads or
 * allocations can't overshoot.
 *
 * A new plan period (BillingService.activatePlan) starts fresh: used counters go to 0, agents keep
 * their allocations if they still fit the new plan (otherwise they are cleared).
 */
import { ClientSession, Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { withTransaction } from '../../../core/db/transaction.js';
import * as AuditService from '../audit/audit.service.js';
import { Tenant, ITenant } from '../tenants/tenant.model.js';
import { lifecycleOf } from '../tenants/tenantLifecycle.service.js';
import { IMembership, Membership } from '../memberships/membership.model.js';

/** Who pays for an upload: the company's pool, or an agent's allocation (their membership). */
export type CreditPayer = { kind: 'company' } | { kind: 'agent'; membershipId: Types.ObjectId };

export const payerOf = (membership: Pick<IMembership, '_id' | 'role'>): CreditPayer =>
  membership.role === 'agent' ? { kind: 'agent', membershipId: membership._id } : { kind: 'company' };

/** "Low" when at most 10% (and at least 5 credits' worth) is left. */
export const lowThreshold = (total: number) => Math.max(5, Math.ceil(total * 0.1));

const field = (name: string) => ({ $ifNull: [`$entitlements.aiCredits.${name}`, 0] });
/** What is reserved for agents and not used yet. */
const reservedExpr = { $max: [0, { $subtract: [field('allocated'), field('agentUsed')] }] };
const ACTIVE_SOURCES = { $in: ['trial', 'subscription'] };

export const EXHAUSTED = { message: 'You have no policy credits left. Contact Insuraa to add more.', code: 'AI_CREDITS_EXHAUSTED' };
const RESERVED = { message: "Your remaining policy credits are allocated to agents. Reduce an agent's allocation on the Agents page to use them.", code: 'CREDITS_ALLOCATED_TO_AGENTS' };
const AGENT_EXHAUSTED = { message: 'You have used all the policy credits your company gave you. Ask your company to allocate more.', code: 'AGENT_CREDITS_EXHAUSTED' };

/* ---------------- views ---------------- */

export interface CompanyCredits {
  /** null = unlimited. */
  total: number | null;
  used: number;
  remaining: number | null;
  allocatedToAgents: number;
  usedByAgents: number;
  usedByCompany: number;
  /** Not reserved for any agent: what the company can still use itself or allocate. */
  unallocated: number | null;
  low: boolean;
}

export interface AgentCredits {
  allocated: number;
  used: number;
  remaining: number;
  low: boolean;
}

export const companyView = (tenant: Pick<ITenant, 'entitlements'>): CompanyCredits => {
  const a = tenant.entitlements?.aiCredits;
  const total = a ? (a.assigned ?? null) : 0;
  const used = a?.used ?? 0;
  const allocatedToAgents = a?.allocated ?? 0;
  const usedByAgents = Math.min(a?.agentUsed ?? 0, used);
  const reserved = Math.max(0, allocatedToAgents - usedByAgents);
  const remaining = total === null ? null : Math.max(0, total - used);
  return {
    total,
    used,
    remaining,
    allocatedToAgents,
    usedByAgents,
    usedByCompany: Math.max(0, used - usedByAgents),
    unallocated: total === null ? null : Math.max(0, total - used - reserved),
    low: total !== null && remaining! <= lowThreshold(total),
  };
};

export const agentView = (membership: Pick<IMembership, 'policyCredits'>): AgentCredits => {
  const allocated = membership.policyCredits?.allocated ?? 0;
  const used = membership.policyCredits?.used ?? 0;
  const remaining = Math.max(0, allocated - used);
  return { allocated, used, remaining, low: allocated > 0 && remaining <= lowThreshold(allocated) };
};

/** What the signed-in member sees: their own allocation (agents) or the company's pool. */
export const forMember = async (tenantId: Types.ObjectId, membership: Pick<IMembership, '_id' | 'role' | 'policyCredits'>) => {
  if (membership.role === 'agent') {
    const fresh = await Membership.findById(membership._id).select('policyCredits').lean();
    return { scope: 'agent' as const, ...agentView(fresh ?? membership) };
  }
  const tenant = await Tenant.findById(tenantId).select('entitlements').lean();
  return { scope: 'company' as const, ...companyView(tenant ?? { entitlements: undefined as never }) };
};

/* ---------------- spending ---------------- */

/**
 * A company created before allowances existed: on a paid plan it keeps working without a limit;
 * otherwise refused until `npm run tenants:migrate-lifecycle` (same rule as EntitlementService).
 */
const legacyUnlimited = async (tenantId: Types.ObjectId, session?: ClientSession) => {
  const tenant = await Tenant.findById(tenantId).select('entitlements lifecycle status trial infra').session(session ?? null).lean();
  if (!tenant || (tenant.entitlements?.source && tenant.entitlements.source !== 'none')) return { tenant, unlimited: false };
  if (lifecycleOf(tenant).state === 'ACTIVE_PAID') return { tenant, unlimited: true };
  throw ApiError.forbidden("Your company's allowances have not been set up yet. Contact Insuraa support.", 'ENTITLEMENTS_NOT_SET');
};

/** Takes one credit for an upload, or throws 403 (AI_CREDITS_EXHAUSTED, CREDITS_ALLOCATED_TO_AGENTS, AGENT_CREDITS_EXHAUSTED). */
export const consume = async (tenantId: Types.ObjectId, payer: CreditPayer, session?: ClientSession): Promise<void> => {
  const agent = payer.kind === 'agent';
  if (agent) {
    const taken = await Membership.updateOne(
      { _id: payer.membershipId, tenantId, role: 'agent', $expr: { $lt: [{ $ifNull: ['$policyCredits.used', 0] }, { $ifNull: ['$policyCredits.allocated', 0] }] } },
      { $inc: { 'policyCredits.used': 1 } },
      { session }
    );
    if (taken.modifiedCount !== 1) throw ApiError.forbidden(AGENT_EXHAUSTED.message, AGENT_EXHAUSTED.code);
  }
  // Agents spend their own reservation; company users only what no agent holds.
  const needed = agent ? { $add: [field('used'), 1] } : { $add: [field('used'), 1, reservedExpr] };
  const filter: Record<string, unknown> = { _id: tenantId, 'entitlements.source': ACTIVE_SOURCES, $or: [{ 'entitlements.aiCredits.assigned': { $type: 'null' } }, { $expr: { $lte: [needed, field('assigned')] } }] };
  const updated = await Tenant.updateOne(
    filter,
    { $inc: { 'entitlements.aiCredits.used': 1, ...(agent ? { 'entitlements.aiCredits.agentUsed': 1 } : {}) } },
    { session }
  );
  if (updated.modifiedCount === 1) return;
  const { tenant, unlimited } = await legacyUnlimited(tenantId, session);
  if (unlimited) return;
  const view = tenant ? companyView(tenant) : null;
  if (!agent && view && (view.remaining ?? 0) > 0) throw ApiError.forbidden(RESERVED.message, RESERVED.code);
  throw ApiError.forbidden(EXHAUSTED.message, EXHAUSTED.code);
};

/** Gives back one credit consume() took (a refunded reading). Never below zero. */
export const release = async (tenantId: Types.ObjectId, payer: CreditPayer, session?: ClientSession): Promise<void> => {
  if (payer.kind === 'agent') {
    await Membership.updateOne({ _id: payer.membershipId, 'policyCredits.used': { $gte: 1 } }, { $inc: { 'policyCredits.used': -1 } }, { session });
    const back = await Tenant.updateOne(
      { _id: tenantId, 'entitlements.aiCredits.used': { $gte: 1 }, 'entitlements.aiCredits.agentUsed': { $gte: 1 } },
      { $inc: { 'entitlements.aiCredits.used': -1, 'entitlements.aiCredits.agentUsed': -1 } },
      { session }
    );
    if (back.modifiedCount === 1) return;
  }
  await Tenant.updateOne({ _id: tenantId, 'entitlements.aiCredits.used': { $gte: 1 } }, { $inc: { 'entitlements.aiCredits.used': -1 } }, { session });
};

/** Cheap check before accepting a large upload (the transaction in submit() is the real one). */
export const assertCanUpload = async (tenantId: Types.ObjectId, membership: Pick<IMembership, '_id' | 'role' | 'policyCredits'>): Promise<void> => {
  const credits = await forMember(tenantId, membership);
  if (credits.scope === 'agent') {
    if (credits.remaining <= 0) throw ApiError.forbidden(AGENT_EXHAUSTED.message, AGENT_EXHAUSTED.code);
    const tenant = await Tenant.findById(tenantId).select('entitlements').lean();
    const pool = tenant ? companyView(tenant) : null;
    if (pool && pool.remaining !== null && pool.remaining <= 0 && tenant?.entitlements?.source && tenant.entitlements.source !== 'none') throw ApiError.forbidden(EXHAUSTED.message, EXHAUSTED.code);
    return;
  }
  const tenant = await Tenant.findById(tenantId).select('entitlements').lean();
  if (!tenant?.entitlements?.source || tenant.entitlements.source === 'none') return; // decided in consume()
  if (credits.unallocated !== null && credits.unallocated <= 0) {
    if ((credits.remaining ?? 0) > 0) throw ApiError.forbidden(RESERVED.message, RESERVED.code);
    throw ApiError.forbidden(EXHAUSTED.message, EXHAUSTED.code);
  }
};

/* ---------------- allocating to agents ---------------- */

export const MAX_ALLOCATION = 10_000_000;

/**
 * Sets an agent's allocation (the company's admins only; checked by the route). Refused below what
 * the agent already used (ALLOCATION_BELOW_USED) or above what the company has free
 * (INSUFFICIENT_CREDITS, with how many are free). Lowering it gives the difference back to the company.
 */
export const allocate = async (input: { tenantId: Types.ObjectId; membershipId: Types.ObjectId; allocated: number; actorId: Types.ObjectId }) => {
  const { tenantId, membershipId, allocated, actorId } = input;
  if (!Number.isInteger(allocated) || allocated < 0 || allocated > MAX_ALLOCATION) throw ApiError.badRequest('Enter a whole number of credits.');
  return withTransaction(async (session) => {
    const member = await Membership.findOne({ _id: membershipId, tenantId, role: 'agent' }).session(session).lean();
    if (!member) throw ApiError.notFound('Agent not found.');
    const before = member.policyCredits?.allocated ?? 0;
    const used = member.policyCredits?.used ?? 0;
    if (allocated < used) throw new ApiError(409, `This agent has already used ${used} credits, so the allocation can't be lower than ${used}.`, { used }, 'ALLOCATION_BELOW_USED');
    const change = allocated - before;
    if (change > 0 && member.status === 'disabled') throw ApiError.conflict('This agent no longer has access. You can only lower their allocation.', 'AGENT_REMOVED');
    if (change !== 0) {
      const tenantFilter: Record<string, unknown> = { _id: tenantId };
      if (change > 0) {
        // companyUsed + allocated + change <= assigned (unlimited plans: no ceiling).
        const companyUsed = { $max: [0, { $subtract: [field('used'), field('agentUsed')] }] };
        tenantFilter.$or = [{ 'entitlements.aiCredits.assigned': { $type: 'null' } }, { $expr: { $lte: [{ $add: [companyUsed, field('allocated'), change] }, field('assigned')] } }];
      }
      const moved = await Tenant.updateOne(tenantFilter, { $inc: { 'entitlements.aiCredits.allocated': change } }, { session });
      if (moved.modifiedCount !== 1) {
        const tenant = await Tenant.findById(tenantId).select('entitlements').session(session).lean();
        const free = tenant ? (companyView(tenant).unallocated ?? 0) : 0;
        throw new ApiError(409, `Only ${free} credits are free to allocate. Lower another agent's allocation or upgrade your plan.`, { unallocated: free }, 'INSUFFICIENT_CREDITS');
      }
      // Same value and still above what was used, or the whole change is undone (a parallel edit).
      const set = await Membership.updateOne(
        { _id: membershipId, $expr: { $and: [{ $eq: [{ $ifNull: ['$policyCredits.allocated', 0] }, before] }, { $lte: [{ $ifNull: ['$policyCredits.used', 0] }, allocated] }] } },
        { $set: { 'policyCredits.allocated': allocated } },
        { session }
      );
      if (set.modifiedCount !== 1) throw ApiError.conflict('This allocation was changed at the same time. Reload and try again.', 'ALLOCATION_CHANGED');
      await AuditService.record(
        { actor: { kind: 'user', id: actorId.toString() }, action: 'tenant.credits.allocated', resourceType: 'Membership', resourceId: membershipId.toString(), metadata: { tenantId: tenantId.toString(), from: before, to: allocated } },
        session
      );
    }
    const [tenant, fresh] = await Promise.all([Tenant.findById(tenantId).select('entitlements').session(session).lean(), Membership.findById(membershipId).select('policyCredits').session(session).lean()]);
    return { company: companyView(tenant!), agent: agentView(fresh ?? member) };
  });
};

/* ---------------- changing the total mid-period ---------------- */

/**
 * Sets the plan total of the CURRENT period (e.g. a plan's credits applied to clients already on
 * it), keeping what was used. Agents keep their allocations when they still fit; if not, they are
 * lowered to what each agent already used (the rest goes back to the company).
 */
export const setTotal = async (tenantId: Types.ObjectId, total: number | null, session: ClientSession) => {
  const tenant = await Tenant.findById(tenantId).select('entitlements').session(session).lean();
  const a = tenant?.entitlements?.aiCredits;
  const companyUsed = Math.max(0, (a?.used ?? 0) - (a?.agentUsed ?? 0));
  const set: Record<string, unknown> = { 'entitlements.aiCredits.assigned': total };
  if (total !== null && companyUsed + (a?.allocated ?? 0) > total) {
    const agents = await Membership.find({ tenantId, role: 'agent', 'policyCredits.allocated': { $gt: 0 } }).select('policyCredits').session(session).lean();
    let allocated = 0;
    for (const m of agents) {
      const used = m.policyCredits?.used ?? 0;
      allocated += used;
      await Membership.updateOne({ _id: m._id }, { $set: { 'policyCredits.allocated': used } }, { session });
    }
    set['entitlements.aiCredits.allocated'] = allocated;
  }
  await Tenant.updateOne({ _id: tenantId }, { $set: set }, { session });
};

/* ---------------- a new plan period ---------------- */

/**
 * The tenant fields to $set when a plan period starts (inside activatePlan's transaction): the new
 * total, used counters back to 0, agents' allocations kept when they fit the new total.
 */
export const startPeriod = async (tenantId: Types.ObjectId, total: number | null, session: ClientSession): Promise<Record<string, unknown>> => {
  const [sum] = await Membership.aggregate<{ allocated: number }>([
    { $match: { tenantId, role: 'agent', 'policyCredits.allocated': { $gt: 0 } } },
    { $group: { _id: null, allocated: { $sum: '$policyCredits.allocated' } } },
  ]).session(session);
  let allocated = sum?.allocated ?? 0;
  if (total !== null && allocated > total) {
    await Membership.updateMany({ tenantId, 'policyCredits.allocated': { $gt: 0 } }, { $set: { 'policyCredits.allocated': 0 } }, { session });
    allocated = 0;
  }
  await Membership.updateMany({ tenantId, 'policyCredits.used': { $gt: 0 } }, { $set: { 'policyCredits.used': 0 } }, { session });
  return {
    'entitlements.aiCredits.assigned': total,
    'entitlements.aiCredits.used': 0,
    'entitlements.aiCredits.agentUsed': 0,
    'entitlements.aiCredits.allocated': allocated,
  };
};
