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
import { BillingService } from '../billing/billing.service.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { ListTenantsQuery, AssignPlanBody } from './tenant.validation.js';
import { TenantInfraStatus } from '../atlas/atlasRegistry.shared.js';
import { LifecycleState, effectiveState, trialDaysLeft } from './tenantLifecycle.js';
import { lifecycleOf, runningTrialState, trialEnd, trialEntitlements } from './tenantLifecycle.service.js';
import { AuditService } from '../audit/audit.service.js';
import { WorkerHealth } from '../workers/workerHealth.js';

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

export class TenantService {
  /**
   * Seed script and tests: a client on the shared database with its trial running, its owner user
   * (if new, with their own password) and the owner membership, all in one transaction.
   */
  static async createTenantWithOwner(input: CreateTenantInput): Promise<CreateTenantResult> {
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
      } else if (owner.isSuperAdmin) {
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
  }

  /** Super Admin: creates the client only. The owner is invited (see tenantOnboarding.service.ts). */
  static async createTenantShell(input: { companyName: string; phone?: string; gstNumber?: string; trialDays?: number }, createdBy: Types.ObjectId): Promise<ITenant> {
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
  }

  /** Safe shape for the frontend. Infrastructure details are reduced to the workspace state. */
  static toPublic(tenant: ITenant) {
    const lc = lifecycleOf(tenant);
    const e = tenant.entitlements;
    const allowance = (a?: { assigned: number | null; used: number }) =>
      a ? { assigned: a.assigned, used: a.used, remaining: a.assigned === null ? null : Math.max(0, a.assigned - a.used) } : { assigned: 0, used: 0, remaining: 0 };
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
      entitlements: { source: e?.source ?? 'none', policies: allowance(e?.policies), aiCredits: allowance(e?.aiCredits) },
      settings: tenant.settings,
      workspaceStatus: tenant.infra?.status ?? 'LEGACY_SHARED',
    };
  }

  /**
   * Atomically reserves `amount` units of a plan limit (e.g. one more customer).
   * Check and increment happen in one update, so two parallel requests can't both pass.
   */
  static async consumeQuota(tenantId: Types.ObjectId, key: UsageKey, amount = 1, session?: ClientSession): Promise<void> {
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
  }

  static async releaseQuota(tenantId: Types.ObjectId, key: UsageKey, amount = 1, session?: ClientSession): Promise<void> {
    await Tenant.updateOne({ _id: tenantId, [`usage.${key}`]: { $gte: amount } }, { $inc: { [`usage.${key}`]: -amount } }, { session });
  }

  // ---------------- Super admin operations ----------------

  private static async findOrFail(id: string) {
    if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid client id.');
    const tenant = await Tenant.findById(id);
    if (!tenant) throw ApiError.notFound('Client not found.');
    return tenant;
  }

  static async list(q: ListTenantsQuery) {
    const filter: Record<string, unknown> = {};
    if (q.state) filter['lifecycle.state'] = q.state;
    if (q.search) {
      const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
      filter.$or = [{ name: rx }, { slug: rx }];
    }
    const [tenants, total] = await Promise.all([
      Tenant.find(filter)
        .populate('ownerUserId', 'name email phone')
        .populate('currentPlanId', 'name code')
        .sort({ createdAt: -1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit)
        .lean(),
      Tenant.countDocuments(filter),
    ]);
    return {
      tenants: tenants.map((t) => {
        const pub = TenantService.toPublic(t as ITenant);
        return {
          ...t,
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
      totalPages: Math.ceil(total / q.limit),
    };
  }

  /** Customers created during the trial, read from wherever the tenant's data lives (null if unavailable). */
  private static async customersDuringTrial(tenant: ITenant, cutoff: Date): Promise<number | null> {
    try {
      const status = tenant.infra?.status ?? 'LEGACY_SHARED';
      if (status !== 'READY' && status !== 'LEGACY_SHARED') return 0;
      const models = status === 'READY' ? await tenantConnections.getTenantModels(tenant) : legacyModels();
      return await runWithContext({ tenantId: tenant._id }, async () => await models.Customer.countDocuments({ createdAt: { $lt: cutoff } }));
    } catch {
      return null;
    }
  }

  /** Full client view: lifecycle, allowances, owner, members, billing and trial activity. */
  static async detail(id: string) {
    const tenant = await TenantService.findOrFail(id);
    const plain = tenant.toObject() as ITenant;
    const lc = lifecycleOf(plain);
    const pub = TenantService.toPublic(plain);
    const [owner, members, billing, customersDuringTrial, worker] = await Promise.all([
      tenant.populate('ownerUserId', 'name email phone lastLoginAt').then((t) => t.ownerUserId),
      Membership.find({ tenantId: tenant._id }).populate('userId', 'name email lastLoginAt').lean(),
      BillingService.listForTenant(tenant._id),
      TenantService.customersDuringTrial(plain, lc.convertedAt ?? new Date()),
      WorkerHealth.liveProvisioningWorker(),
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
      ...billing,
    };
  }

  /** The client's audit entries for Super Admin, newest first, with the acting user's name. */
  static async auditTrail(id: string, category: 'deletion' | 'all', limit = 100) {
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
  }

  static async assignPlan(id: string, input: AssignPlanBody, actorId: Types.ObjectId) {
    const tenant = await TenantService.findOrFail(id);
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
  }
}
