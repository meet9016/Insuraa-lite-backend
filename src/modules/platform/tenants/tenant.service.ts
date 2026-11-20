/**
 * Tenant (client company) business logic.
 *
 * Used by registration, the team and customer services, the onboarding service and the Super Admin
 * tenant controller. Contains: creating a client (Super Admin: tenant only, the owner joins by
 * invitation; seed/tests: tenant + owner + membership in one transaction), the public tenant shape
 * for the frontend, atomic user/customer limit counters (consumeQuota / releaseQuota) and the
 * Super Admin list/detail/plan operations. Lifecycle changes (trial, suspend, reactivate, extend)
 * are in tenantLifecycle.service.ts; policy and AI allowances in entitlements.service.ts.
 *
 * Infrastructure: with PROVISIONING_MODE=off new clients use the shared database (LEGACY_SHARED)
 * and their trial starts at once. Otherwise they start in PROVISIONING and the trial starts when
 * provisioning finishes (steps/10-activate.ts).
 */
import crypto from 'node:crypto';
import { ClientSession, Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { withTransaction } from '../../../core/db/transaction.js';
import { tenantConnections } from '../../../core/db/tenantConnections.js';
import { legacyModels } from '../../../core/db/tenantModels.js';
import { runWithContext } from '../../../core/context/requestContext.js';
import { User, IUser } from '../users/user.model.js';
import { Membership } from '../memberships/membership.model.js';
import { TenantRole } from '../memberships/roles.js';
import { Tenant, ITenant, UsageKey, LIMIT_FOR } from './tenant.model.js';
import * as BillingService from '../billing/billing.service.js';
import { ListTenantsQuery, AssignPlanBody } from './tenant.validation.js';
import { TenantInfraStatus } from '../atlas/atlasRegistry.shared.js';
import { LifecycleState, effectiveState, trialDaysLeft } from './tenantLifecycle.js';
import { lifecycleOf, runningTrialState, trialEnd, trialEntitlements } from './tenantLifecycle.service.js';
import * as AuditService from '../audit/audit.service.js';
import * as WorkerHealth from '../workers/workerHealth.js';
import { isPlatformAccount } from '../staff/platformRoles.js';
import { clientFilter, loadClientExtras, pageOfClientIds } from '../crm/clientQuery.js';

export interface CreateTenantInput {
  tenantName: string;
  phone?: string;
  gstNumber?: string;
  owner: {
    name: string;
    email: string;
    phone?: string;
    /** The owner's own password. */
    password: string;
  };
  trialDays?: number;
  createdBy?: Types.ObjectId | null;
  /** Refuse a second trial for the same email or GST number. */
  enforceSingleTrial: boolean;
}

export interface CreateTenantResult {
  tenant: ITenant;
  owner: IUser;
}

const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'client';

export const uniqueSlug = async (name: string, session?: ClientSession): Promise<string> => {
  const base = slugify(name);
  if (!(await Tenant.exists({ slug: base }).session(session ?? null))) return base;
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
};

/**
 * Lifecycle, allowances and infrastructure for a brand-new client. `provisioned`: it gets its own
 * Atlas database and starts in PROVISIONING (the trial starts when it is ready). Otherwise it uses
 * the shared database and its trial starts now.
 */
export const initialState = (provisioned: boolean, now = new Date(), trialDays = env.TRIAL_DAYS) => {
  const history = (state: LifecycleState) => [{ from: null, to: state, at: now, actor: { kind: 'system', id: 'tenant-created' }, reason: null }];
  if (provisioned) {
    // The trial starts when provisioning finishes (step 10), with this length.
    return {
      lifecycle: { state: 'PROVISIONING' as LifecycleState, stateChangedAt: now, trialDays, history: history('PROVISIONING') },
      entitlements: { source: 'none' as const, policies: { assigned: 0, used: 0 }, aiCredits: { assigned: 0, used: 0 }, assignedAt: null },
      infra: { status: 'NOT_STARTED' as TenantInfraStatus },
    };
  }
  const endsAt = trialEnd(now, trialDays);
  const state = runningTrialState(endsAt, now.getTime());
  return {
    lifecycle: { state, stateChangedAt: now, trialStartedAt: now, trialEndsAt: endsAt, history: history(state) },
    entitlements: trialEntitlements(now),
    infra: { status: 'LEGACY_SHARED' as TenantInfraStatus },
  };
};

/**
 * Seed script and tests: a client on the shared database with its trial running, its owner user
 * (if new, with their own password) and the owner membership, all in one transaction.
 */
export const createTenantWithOwner = async (input: CreateTenantInput): Promise<CreateTenantResult> => {
  const email = input.owner.email.toLowerCase().trim();
  const trialDays = input.trialDays ?? env.TRIAL_DAYS;

  return withTransaction(async (session) => {
    let owner = await User.findOne({ email }).session(session);

    if (input.enforceSingleTrial) {
      if (owner?.trialUsed) {
        throw ApiError.conflict('A free trial has already been used with this email.', 'TRIAL_ALREADY_USED');
      }
      if (input.gstNumber && (await Tenant.exists({ 'contact.gstNumber': input.gstNumber.toUpperCase() }).session(session))) {
        throw ApiError.conflict('A free trial has already been used for this GST number.', 'TRIAL_ALREADY_USED');
      }
    }

    if (!owner) {
      [owner] = await User.create([{ name: input.owner.name, email, phone: input.owner.phone, password: input.owner.password }], { session });
    } else if (isPlatformAccount(owner)) {
      throw ApiError.badRequest('A super admin account cannot own a client.');
    }

    const now = new Date();
    const [tenant] = await Tenant.create(
      [
        {
          name: input.tenantName,
          slug: await uniqueSlug(input.tenantName, session),
          ownerUserId: owner._id,
          ...initialState(false, now, trialDays),
          origin: 'seed',
          limits: { maxUsers: env.TRIAL_MAX_USERS, maxCustomers: env.TRIAL_MAX_CUSTOMERS },
          usage: { users: 1, customers: 0 },
          contact: { phone: input.phone, gstNumber: input.gstNumber },
          createdBy: input.createdBy ?? owner._id,
        },
      ],
      { session }
    );

    await Membership.create([{ userId: owner._id, tenantId: tenant._id, role: TenantRole.OWNER, status: 'active', joinedAt: now }], { session });

    owner.trialUsed = true;
    await owner.save({ session });

    return { tenant: tenant.toObject() as ITenant, owner };
  });
};

/** Super Admin: creates the client only. The owner is invited (see tenantOnboarding.service.ts). */
export const createTenantShell = async (input: { companyName: string; phone?: string; gstNumber?: string; trialDays?: number }, createdBy: Types.ObjectId): Promise<ITenant> => {
  const now = new Date();
  const tenant = await Tenant.create({
    name: input.companyName,
    slug: await uniqueSlug(input.companyName),
    ownerUserId: null,
    ...initialState(env.PROVISIONING_MODE !== 'off', now, input.trialDays ?? env.TRIAL_DAYS),
    origin: 'superadmin',
    limits: { maxUsers: env.TRIAL_MAX_USERS, maxCustomers: env.TRIAL_MAX_CUSTOMERS },
    usage: { users: 0, customers: 0 },
    contact: { phone: input.phone, gstNumber: input.gstNumber },
    createdBy,
  });
  return tenant.toObject() as ITenant;
};

/** Policy credits reserved for agents, and what is left for the company (see policyCredits.service.ts). */
const creditSplit = (a?: { assigned: number | null; used: number; allocated?: number; agentUsed?: number }) => {
  const allocated = a?.allocated ?? 0;
  const reserved = Math.max(0, allocated - (a?.agentUsed ?? 0));
  // Older documents may lack `used` (or `assigned`); treat a missing number as 0, never NaN.
  return { allocated, unallocated: !a ? 0 : a.assigned === null ? null : Math.max(0, (a.assigned ?? 0) - (a.used ?? 0) - reserved) };
};

/** Safe shape for the frontend. Infrastructure details are reduced to the workspace state. */
export const toPublic = (tenant: ITenant) => {
  const lc = lifecycleOf(tenant);
  const e = tenant.entitlements;
  // Older documents may lack `used` (or `assigned`): fill them so the API always sends numbers.
  const allowance = (a?: { assigned: number | null; used: number }) => {
    if (!a) return { assigned: 0, used: 0, remaining: 0 };
    const assigned = a.assigned === null ? null : a.assigned ?? 0;
    const used = a.used ?? 0;
    return { assigned, used, remaining: assigned === null ? null : Math.max(0, assigned - used) };
  };
  return {
    id: tenant._id.toString(),
    name: tenant.name,
    slug: tenant.slug,
    lifecycleState: effectiveState(lc),
    trialStartedAt: lc.trialStartedAt ?? null,
    trialEndsAt: lc.trialEndsAt ?? null,
    trialDaysLeft: trialDaysLeft(lc),
    currentPlanId: tenant.currentPlanId ?? null,
    limits: tenant.limits,
    usage: tenant.usage,
    entitlements: { source: e?.source ?? 'none', policies: allowance(e?.policies), aiCredits: { ...allowance(e?.aiCredits), ...creditSplit(e?.aiCredits) } },
    settings: tenant.settings,
    workspaceStatus: tenant.infra?.status ?? 'LEGACY_SHARED',
  };
};

/**
 * Atomically reserves `amount` units of a plan limit (e.g. one more customer).
 * Check and increment happen in one update, so two parallel requests can't both pass.
 */
export const consumeQuota = async (tenantId: Types.ObjectId, key: UsageKey, amount = 1, session?: ClientSession): Promise<void> => {
  const limitField = `limits.${LIMIT_FOR[key]}`;
  const usageField = `usage.${key}`;
  const updated = await Tenant.findOneAndUpdate(
    {
      _id: tenantId,
      $or: [{ [limitField]: null }, { $expr: { $lte: [{ $add: [`$${usageField}`, amount] }, `$${limitField}`] } }],
    },
    { $inc: { [usageField]: amount } },
    { returnDocument: 'after', session }
  );
  if (!updated) {
    throw ApiError.forbidden(`Your plan's ${key} limit has been reached. Upgrade to add more.`, 'PLAN_LIMIT_REACHED');
  }
};

export const releaseQuota = async (tenantId: Types.ObjectId, key: UsageKey, amount = 1, session?: ClientSession): Promise<void> => {
  await Tenant.updateOne({ _id: tenantId, [`usage.${key}`]: { $gte: amount } }, { $inc: { [`usage.${key}`]: -amount } }, { session });
};

// ---------------- Super admin operations ----------------

const findOrFail = async (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid client id.');
  const tenant = await Tenant.findById(id);
  if (!tenant) throw ApiError.notFound('Client not found.');
  return tenant;
};

/**
 * Super Admin Clients list: the CRM filters and sorts (crm/clientQuery.ts: assigned staff, account,
 * billing, activity, follow-ups, search incl. owner email) plus, per client, the assigned staff
 * member, the current subscription, usage activity and CRM summaries.
 */
export const list = async (q: ListTenantsQuery) => {
  const { ids, total, totalPages } = await pageOfClientIds(await clientFilter(q), q);
  const docs = await Tenant.find({ _id: { $in: ids } })
    .populate('ownerUserId', 'name email phone')
    .populate('currentPlanId', 'name code')
    .lean();
  const byId = new Map(docs.map((d) => [d._id.toString(), d]));
  const tenants = ids.map((id) => byId.get(id.toString())).filter((t): t is NonNullable<typeof t> => !!t);
  const extras = await loadClientExtras(tenants);
  return {
    tenants: tenants.map((t) => {
      const pub = toPublic(t as ITenant);
      return {
        ...t,
        assignedStaff: extras.staffOf(t),
        subscription: extras.subscriptionOf(t),
        activity: { lastLoginAt: t.activity?.lastLoginAt ?? null, lastActiveAt: t.activity?.lastActiveAt ?? null },
        crm: { assignedAt: t.crm?.assignedAt ?? null, lastInteractionAt: t.crm?.lastInteractionAt ?? null, nextFollowUpAt: t.crm?.nextFollowUpAt ?? null },
        lifecycleState: pub.lifecycleState,
        trialStartedAt: pub.trialStartedAt,
        trialEndsAt: pub.trialEndsAt,
        trialDaysLeft: pub.trialDaysLeft,
        retentionEndsAt: lifecycleOf(t as ITenant).retentionEndsAt ?? null,
        entitlements: pub.entitlements,
        workspaceStatus: pub.workspaceStatus,
      };
    }),
    total,
    page: q.page,
    limit: q.limit,
    totalPages,
  };
};

/** Customers created during the trial, read from wherever the tenant's data lives (null if unavailable). */
const countCustomersDuringTrial = async (tenant: ITenant, cutoff: Date): Promise<number | null> => {
  try {
    const status = tenant.infra?.status ?? 'LEGACY_SHARED';
    if (status !== 'READY' && status !== 'LEGACY_SHARED') return 0;
    const models = status === 'READY' ? await tenantConnections.getTenantModels(tenant) : legacyModels();
    return await runWithContext({ tenantId: tenant._id }, async () => await models.Customer.countDocuments({ createdAt: { $lt: cutoff } }));
  } catch {
    return null;
  }
};

/** Full client view: lifecycle, allowances, owner, members, billing and trial activity. */
export const detail = async (id: string) => {
  const tenant = await findOrFail(id);
  const plain = tenant.toObject() as ITenant;
  const lc = lifecycleOf(plain);
  const pub = toPublic(plain);
  const [owner, members, billing, customersDuringTrial, worker, extras] = await Promise.all([
    tenant.populate('ownerUserId', 'name email phone lastLoginAt').then((t) => t.ownerUserId),
    Membership.find({ tenantId: tenant._id }).populate('userId', 'name email lastLoginAt').lean(),
    BillingService.listForTenant(tenant._id),
    countCustomersDuringTrial(plain, lc.convertedAt ?? new Date()),
    WorkerHealth.liveProvisioningWorker(),
    loadClientExtras([plain]),
  ]);
  return {
    tenant: { ...plain, lifecycleState: pub.lifecycleState, entitlements: pub.entitlements },
    owner,
    members,
    lifecycle: {
      state: pub.lifecycleState,
      storedState: lc.state,
      trialStartedAt: lc.trialStartedAt ?? null,
      trialEndsAt: lc.trialEndsAt ?? null,
      trialDaysLeft: pub.trialDaysLeft,
      retentionEndsAt: lc.retentionEndsAt ?? null,
      convertedAt: lc.convertedAt ?? null,
      suspendedReason: lc.suspendedReason ?? null,
      deletion: plain.lifecycle?.deletion ? { ...plain.lifecycle.deletion, memberUserIds: undefined } : null,
      // Whether a background worker is running right now (deletions are processed only by it).
      deletionWorker: { available: Boolean(worker), lastSeenAt: worker?.beatAt ?? null },
      history: [...(lc.history ?? [])].reverse().slice(0, 50),
    },
    trialSummary: { customersCreatedDuringTrial: customersDuringTrial },
    activity: { lastLoginAt: plain.activity?.lastLoginAt ?? null, lastActiveAt: plain.activity?.lastActiveAt ?? null },
    crm: { assignedStaff: extras.staffOf(plain), assignedAt: plain.crm?.assignedAt ?? null, lastInteractionAt: plain.crm?.lastInteractionAt ?? null, nextFollowUpAt: plain.crm?.nextFollowUpAt ?? null },
    ...billing,
  };
};

/** The client's audit entries for Super Admin, newest first, with the acting user's name. */
export const auditTrail = async (id: string, category: 'deletion' | 'all', limit = 100) => {
  const tenant = await Tenant.findById(id).select('_id').lean();
  if (!tenant) throw ApiError.notFound('Client not found.');
  const entries = await AuditService.listForResource('Tenant', tenant._id.toString(), limit, category === 'deletion' ? ['tenant.deletion.', 'tenant.deleted'] : undefined);
  const userIds = [...new Set(entries.filter((e) => e.actor?.kind === 'user' && e.actor.id && Types.ObjectId.isValid(e.actor.id)).map((e) => e.actor.id!))];
  const users = userIds.length ? await User.find({ _id: { $in: userIds } }).select('name email').lean() : [];
  const names = new Map(users.map((u) => [u._id.toString(), u.name]));
  return entries.map((e) => ({
    id: e._id.toString(),
    action: e.action,
    at: e.at,
    actor: { kind: e.actor?.kind ?? 'system', id: e.actor?.id ?? null, name: e.actor?.id ? names.get(e.actor.id) ?? null : null },
    metadata: e.metadata ?? {},
  }));
};

export const assignPlan = async (id: string, input: AssignPlanBody, actorId: Types.ObjectId) => {
  const tenant = await findOrFail(id);
  return BillingService.activatePlan({
    tenantId: tenant._id,
    planId: input.planId,
    gateway: 'manual',
    periods: input.periods,
    payment:
      input.amountInPaise !== undefined
        ? { amountInPaise: input.amountInPaise, note: input.note ?? 'Manual payment recorded by super admin' }
        : undefined,
    actorId,
  });
};
