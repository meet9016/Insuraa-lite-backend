/**
 * Policy business logic for the current tenant.
 *
 * - The customer must exist in THIS organization (looked up through the tenant's own models, so an
 *   id from another organization is simply not found).
 * - Dates must make sense (end after start). A policy only becomes Active through the server's
 *   checks: required fields present and the end date not in the past.
 * - Status changes follow POLICY_TRANSITIONS; an Active policy past its end date is reported
 *   as Expired (effectiveStatus), whatever the stored value.
 * - Every change is appended to the policy's history (who, when, what).
 * - Delete is only for Draft policies without claims.
 * - Quota: each created policy takes one slot of the company's policy allowance (EntitlementService);
 *   creation is refused at 0 (POLICY_QUOTA_EXCEEDED) and deleting a policy gives nothing back.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { getContext } from '../../../core/context/requestContext.js';
import { EntitlementService } from '../../platform/tenants/entitlements.service.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { IPolicy, PolicyStatus } from './policy.model.js';
import { CreatePolicyInput, ListPoliciesQuery, UpdatePolicyInput } from './policy.validation.js';

export const POLICY_TRANSITIONS: Record<PolicyStatus, readonly PolicyStatus[]> = {
  Draft: ['Active', 'Cancelled'],
  Active: ['Lapsed', 'Cancelled', 'Expired'],
  Lapsed: ['Active', 'Cancelled'],
  Cancelled: [],
  Expired: [],
};

const startOfToday = () => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

export const effectiveStatus = (p: Pick<IPolicy, 'status' | 'endDate'>): PolicyStatus =>
  p.status === 'Active' && p.endDate.getTime() < startOfToday().getTime() ? 'Expired' : p.status;

const present = <T extends Pick<IPolicy, 'status' | 'endDate'>>(p: T) => ({ ...p, effectiveStatus: effectiveStatus(p) });

const assertId = (id: string, what = 'policy') => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest(`Invalid ${what} id.`);
};

const checkDates = (start: Date, end: Date) => {
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw ApiError.badRequest('Invalid policy dates.');
  if (end.getTime() <= start.getTime()) throw ApiError.badRequest('The end date must be after the start date.');
};

const assertCanActivate = (p: Pick<IPolicy, 'endDate' | 'insurer' | 'sumInsuredPaise' | 'premiumPaise'>) => {
  if (p.endDate.getTime() < startOfToday().getTime()) throw ApiError.badRequest('A policy that has already ended cannot be made Active.', 'POLICY_ENDED');
  if (!p.insurer || p.sumInsuredPaise <= 0 || p.premiumPaise <= 0) {
    throw ApiError.badRequest('Insurer, sum insured and premium are required before a policy can be Active.', 'POLICY_INCOMPLETE');
  }
};

export class PolicyService {
  static async create(input: CreatePolicyInput, userId: Types.ObjectId) {
    const { Policy, Customer } = tenantModels();
    if (!(await Customer.exists({ _id: new Types.ObjectId(input.customerId) }))) throw ApiError.badRequest('Customer not found in this organization.', 'CUSTOMER_NOT_FOUND');
    const startDate = new Date(input.startDate);
    const endDate = new Date(input.endDate);
    checkDates(startDate, endDate);
    const { activate, ...fields } = input;
    const draft = { ...fields, startDate, endDate, customerId: new Types.ObjectId(input.customerId) };
    if (activate) assertCanActivate(draft);
    const status: PolicyStatus = activate ? 'Active' : 'Draft';
    // Policy quota: one slot per created policy, taken atomically BEFORE the policy is written.
    // It is given back only if the policy could not be created; deleting a policy later does not.
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw ApiError.forbidden('No workspace selected.', 'NO_TENANT');
    await EntitlementService.consume(tenantId, 'policies');
    try {
      const policy = await Policy.create({ ...draft, status, createdBy: userId, updatedBy: userId, history: [{ at: new Date(), by: userId, action: 'created', from: null, to: status }] });
      return present(policy.toJSON() as IPolicy);
    } catch (error) {
      await EntitlementService.release(tenantId, 'policies');
      if ((error as { code?: number }).code === 11000) throw ApiError.conflict('A policy with this number already exists.', 'DUPLICATE');
      throw error;
    }
  }

  static async list(q: ListPoliciesQuery) {
    const { Policy, Customer } = tenantModels();
    const filter: Record<string, unknown> = {};
    if (q.status === 'Expired') filter.$or = [{ status: 'Expired' }, { status: 'Active', endDate: { $lt: startOfToday() } }];
    else if (q.status === 'Active') Object.assign(filter, { status: 'Active', endDate: { $gte: startOfToday() } });
    else if (q.status) filter.status = q.status;
    if (q.type) filter.type = q.type;
    if (q.customerId) filter.customerId = new Types.ObjectId(q.customerId);
    if (q.search) {
      const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
      filter.$and = [{ $or: [{ policyNumber: rx }, { insurer: rx }, { planName: rx }] }];
    }
    const skip = (q.page - 1) * q.limit;
    const [rows, total] = await Promise.all([
      Policy.find(filter).select('-history').sort({ createdAt: -1 }).skip(skip).limit(q.limit).lean(),
      Policy.countDocuments(filter),
    ]);
    const customers = await Customer.find({ _id: { $in: rows.map((r) => r.customerId) } }).select('name email').lean();
    const byId = new Map(customers.map((c) => [c._id.toString(), { _id: c._id, name: c.name, email: c.email }]));
    const policies = rows.map((r) => ({ ...present(r), customer: byId.get(r.customerId.toString()) ?? null }));
    return { policies, total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
  }

  static async getById(id: string) {
    assertId(id);
    const { Policy, Customer, Claim } = tenantModels();
    const policy = await Policy.findById(id).lean();
    if (!policy) throw ApiError.notFound('Policy not found');
    const [customer, claimCount] = await Promise.all([Customer.findById(policy.customerId).select('name email phone').lean(), Claim.countDocuments({ policyId: policy._id })]);
    const [withUsers] = await attachUsers([{ ...policy }], ['createdBy', 'updatedBy']);
    return { ...present(withUsers as IPolicy), customer, claimCount };
  }

  static async update(id: string, input: UpdatePolicyInput, userId: Types.ObjectId) {
    assertId(id);
    const { Policy } = tenantModels();
    const policy = await Policy.findById(id);
    if (!policy) throw ApiError.notFound('Policy not found');
    if (['Cancelled', 'Expired'].includes(effectiveStatus(policy))) throw ApiError.badRequest('Cancelled or expired policies cannot be edited.', 'POLICY_CLOSED');
    const { startDate, endDate, ...rest } = input;
    policy.set(rest);
    if (startDate) policy.startDate = new Date(startDate);
    if (endDate) policy.endDate = new Date(endDate);
    checkDates(policy.startDate, policy.endDate);
    if (policy.status === 'Active') assertCanActivate(policy);
    policy.updatedBy = userId;
    policy.history.push({ at: new Date(), by: userId, action: 'updated', from: null, to: null });
    await policy.save();
    return present(policy.toJSON() as IPolicy);
  }

  static async changeStatus(id: string, to: PolicyStatus, userId: Types.ObjectId) {
    assertId(id);
    const { Policy } = tenantModels();
    const policy = await Policy.findById(id);
    if (!policy) throw ApiError.notFound('Policy not found');
    const from = effectiveStatus(policy);
    if (!POLICY_TRANSITIONS[from].includes(to)) throw ApiError.badRequest(`A ${from} policy cannot become ${to}.`, 'INVALID_TRANSITION');
    if (to === 'Active') assertCanActivate(policy);
    if (to === 'Expired' && policy.endDate.getTime() >= startOfToday().getTime()) throw ApiError.badRequest('This policy has not ended yet.', 'INVALID_TRANSITION');
    policy.status = to;
    policy.updatedBy = userId;
    policy.history.push({ at: new Date(), by: userId, action: 'status', from, to });
    await policy.save();
    return present(policy.toJSON() as IPolicy);
  }

  static async remove(id: string) {
    assertId(id);
    const { Policy, Claim } = tenantModels();
    const policy = await Policy.findById(id).lean();
    if (!policy) throw ApiError.notFound('Policy not found');
    if (policy.status !== 'Draft') throw ApiError.badRequest('Only draft policies can be deleted; cancel it instead.', 'POLICY_NOT_DRAFT');
    if (await Claim.exists({ policyId: policy._id })) throw ApiError.conflict('This policy has claims.', 'POLICY_HAS_CLAIMS');
    await Policy.deleteOne({ _id: policy._id });
  }
}
