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
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { getContext } from '../../../core/context/requestContext.js';
import { EntitlementService } from '../../platform/tenants/entitlements.service.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { IPolicy, PolicyStatus } from './policy.model.js';
import { CreatePolicyInput, ListPoliciesQuery, UpdatePolicyInput } from './policy.validation.js';
import { ExtractionService } from '../../platform/extractions/extraction.service.js';
import { getDocumentStore } from './policyDocuments.js';
import { ensureCompany, ensurePlan } from '../insurers/insurer.lookup.js';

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

const OPTIONAL_DATES = ['loginDate', 'premiumEndDate', 'issueDate'] as const;
const LIFE_ONLY = ['premiumTermYears', 'premiumEndDate', 'maturityAmountPaise'] as const;
const MOTOR_ONLY = ['odPremiumPaise', 'tpPremiumPaise'] as const;

/**
 * Checks the insurance company / plan references (they must be this company's own records and the
 * plan must belong to the chosen insurance company) and fills `insurer` / `planName` from them.
 * On create, a company / plan given by name only is looked up and added when missing (an added
 * record stays in the list even if the save then fails; a retry reuses it).
 */
const resolveInsurer = async (input: { insuranceCompanyId?: string | null; companyPlanId?: string | null; insurer?: string; planName?: string; newCompany?: string; newPlan?: string }, by?: Types.ObjectId) => {
  const { InsuranceCompany, CompanyPlan } = tenantModels();
  const out: { insuranceCompanyId?: Types.ObjectId | null; companyPlanId?: Types.ObjectId | null; insurer?: string; planName?: string } = {};
  // Not in the list yet (e.g. read from the PDF): use the record with that name, or add it.
  if (by && !input.insuranceCompanyId && input.newCompany) {
    const company = await ensureCompany(input.newCompany, by);
    input = { ...input, insuranceCompanyId: company._id.toString() };
  }
  if (by && input.insuranceCompanyId && !input.companyPlanId && input.newPlan) {
    const company = await InsuranceCompany.findById(input.insuranceCompanyId).lean();
    if (company) input = { ...input, companyPlanId: (await ensurePlan(company._id, input.newPlan, by))._id.toString() };
  }
  if (input.insuranceCompanyId) {
    const company = await InsuranceCompany.findById(input.insuranceCompanyId).lean();
    if (!company) throw ApiError.badRequest('Insurance company not found in this organization.', 'INSURER_NOT_FOUND');
    out.insuranceCompanyId = company._id;
    out.insurer = company.name;
    if (input.companyPlanId) {
      const plan = await CompanyPlan.findOne({ _id: input.companyPlanId, companyId: company._id }).lean();
      if (!plan) throw ApiError.badRequest('That plan does not belong to the selected insurance company.', 'PLAN_NOT_FOUND');
      out.companyPlanId = plan._id;
      out.planName = plan.name;
    } else if (input.companyPlanId === null) out.companyPlanId = null;
  } else if (input.companyPlanId) {
    throw ApiError.badRequest('Choose the insurance company before its plan.', 'INSURER_REQUIRED');
  } else if (input.insuranceCompanyId === null) {
    out.insuranceCompanyId = null;
    out.companyPlanId = null;
  }
  return out;
};

/** Converts the optional dates and drops fields that don't apply to the insurance type. */
const formValues = (input: Record<string, unknown>, type: string) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (v !== undefined) out[k] = v;
  for (const k of OPTIONAL_DATES) if (typeof out[k] === 'string') out[k] = new Date(out[k] as string);
  if (Array.isArray(out.insuredPersons)) {
    out.insuredPersons = (out.insuredPersons as { dateOfBirth?: string | null }[]).map((p) => ({ ...p, dateOfBirth: p.dateOfBirth ? new Date(p.dateOfBirth) : null }));
  }
  if (type !== 'Life') for (const k of LIFE_ONLY) if (k in out) out[k] = null;
  if (type !== 'Motor') for (const k of MOTOR_ONLY) if (k in out) out[k] = null;
  return out;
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
  /**
   * Creates a policy. With `extractionJobId` (saving the policy form prefilled from an AI extraction):
   *   1. the extraction is locked for this save (a double click or retry gets SAVE_IN_PROGRESS or
   *      ALREADY_SAVED; a unique index also allows only one policy per extraction),
   *   2. its kept PDF is copied to the document store and listed on the policy,
   *   3. the policy is created (same rules, quota and validation as any policy),
   *   4. only then is the extraction marked saved and its temporary PDF deleted.
   * If any step fails, the copied document is removed again, the extraction is unlocked and kept:
   * the user can fix the form and save again without a new AI reading or credit.
   */
  static async create(input: CreatePolicyInput, userId: Types.ObjectId) {
    const { Policy, Customer } = tenantModels();
    if (!(await Customer.exists({ _id: new Types.ObjectId(input.customerId) }))) throw ApiError.badRequest('Customer not found in this organization.', 'CUSTOMER_NOT_FOUND');
    const startDate = new Date(input.startDate);
    const endDate = new Date(input.endDate);
    checkDates(startDate, endDate);
    const { activate, extractionJobId, insuranceCompanyId, companyPlanId, newInsuranceCompany, newCompanyPlan, ...rest } = input;
    const insurer = await resolveInsurer({ insuranceCompanyId, companyPlanId, insurer: rest.insurer, planName: rest.planName, newCompany: newInsuranceCompany, newPlan: newCompanyPlan }, userId);
    const fields = { ...formValues(rest as Record<string, unknown>, rest.type), ...insurer };
    if (!fields.insurer) throw ApiError.badRequest('Choose or enter the insurance company.', 'INSURER_REQUIRED');
    const draft = { ...fields, startDate, endDate, customerId: new Types.ObjectId(input.customerId) } as unknown as Record<string, unknown> & Pick<IPolicy, 'endDate' | 'insurer' | 'sumInsuredPaise' | 'premiumPaise'>;
    // "Activate" on a policy that has already ended (e.g. an older policy uploaded for the record)
    // records it as Expired; everything else needed for Active is still required.
    const ended = draft.endDate.getTime() < startOfToday().getTime();
    if (activate) assertCanActivate({ ...draft, endDate: ended ? new Date(8.64e15) : draft.endDate });
    const status: PolicyStatus = activate ? (ended ? 'Expired' : 'Active') : 'Draft';
    const context = getContext();
    const tenantId = context?.tenantId;
    if (!tenantId) throw ApiError.forbidden('No workspace selected.', 'NO_TENANT');

    // Saving from an AI extraction: lock it and take its PDF into the document store.
    const owner = `${userId.toString()}:${crypto.randomBytes(6).toString('hex')}`;
    let extraction: Awaited<ReturnType<typeof ExtractionService.claimForSave>> | null = null;
    let documentId: string | null = null;
    if (extractionJobId) {
      extraction = await ExtractionService.claimForSave(extractionJobId, tenantId, userId, owner);
      if (!extraction.documentPath) {
        await ExtractionService.releaseSave(extraction.job._id, owner);
        throw ApiError.conflict('The uploaded PDF is no longer available on this server. Upload it again.', 'DOCUMENT_UNAVAILABLE');
      }
      try {
        documentId = await getDocumentStore().saveCopy(tenantId.toString(), extraction.documentPath);
      } catch (error) {
        await ExtractionService.releaseSave(extraction.job._id, owner);
        throw error;
      }
      const job = extraction.job;
      draft.documents = [{ documentId, fileName: job.file.name, sizeBytes: job.file.sizeBytes, sha256: job.file.sha256, pages: job.pages?.original ?? null, uploadedAt: job.createdAt, uploadedBy: userId }];
      draft.source = { extractionJobId: job._id };
    }

    // Policy quota: one slot per created policy, taken atomically BEFORE the policy is written.
    // It is given back only if the policy could not be created; deleting a policy later does not.
    const undo = async () => {
      if (documentId) await getDocumentStore().remove(tenantId.toString(), documentId).catch(() => undefined);
      if (extraction) await ExtractionService.releaseSave(extraction.job._id, owner);
    };
    try {
      await EntitlementService.consume(tenantId, 'policies');
    } catch (error) {
      await undo();
      throw error;
    }
    let created;
    try {
      created = await Policy.create({ ...draft, status, createdBy: userId, updatedBy: userId, history: [{ at: new Date(), by: userId, action: extraction ? 'created_from_pdf' : 'created', from: null, to: status }] });
    } catch (error) {
      await EntitlementService.release(tenantId, 'policies');
      await undo();
      const e = error as { code?: number; keyPattern?: Record<string, unknown> };
      if (e.code === 11000 && e.keyPattern && 'source.extractionJobId' in e.keyPattern) throw ApiError.conflict('A policy was already saved from this PDF.', 'ALREADY_SAVED');
      if (e.code === 11000) throw ApiError.conflict('A policy with this number already exists.', 'DUPLICATE');
      throw error;
    }
    if (extraction) await ExtractionService.completeSave(extraction.job._id, owner, created._id);
    return present(created.toJSON() as IPolicy);
  }

  /** A document attached to a policy of this company, as a stream (or 404). */
  static async document(id: string, documentId: string) {
    assertId(id);
    const { Policy } = tenantModels();
    const policy = await Policy.findById(id).select('documents').lean();
    const doc = policy?.documents?.find((d) => d.documentId === documentId);
    const tenantId = getContext()?.tenantId;
    if (!policy || !doc || !tenantId) throw ApiError.notFound('Document not found');
    const stream = await getDocumentStore().open(tenantId.toString(), doc.documentId);
    if (!stream) throw ApiError.notFound('Document file not found');
    return { doc, stream };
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
      // Also the customer's name (My Policies searches by insured name too).
      const named = await Customer.find({ name: rx }).select('_id').limit(200).lean();
      filter.$and = [{ $or: [{ policyNumber: rx }, { insurer: rx }, { planName: rx }, ...(named.length ? [{ customerId: { $in: named.map((c) => c._id) } }] : [])] }];
    }
    const skip = (q.page - 1) * q.limit;
    const [rows, total] = await Promise.all([
      Policy.find(filter).select('-history').sort({ createdAt: -1 }).skip(skip).limit(q.limit).lean(),
      Policy.countDocuments(filter),
    ]);
    const customers = await Customer.find({ _id: { $in: rows.map((r) => r.customerId) } }).select('name email phone').lean();
    const byId = new Map(customers.map((c) => [c._id.toString(), { _id: c._id, name: c.name, email: c.email, phone: c.phone }]));
    const policies = rows.map((r) => ({ ...present(r), customer: byId.get(r.customerId.toString()) ?? null }));
    return { policies, total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
  }

  /**
   * Dashboard overview of this workspace's policies (real data only): counts and premium by
   * effective status and by type, policies added per month (last 6 months, India time), renewals
   * due in the next 30 days and the latest policies. Amounts are paise.
   */
  static async summary() {
    const { Policy, Customer } = tenantModels();
    const today = startOfToday();
    const in30 = new Date(today.getTime() + 30 * 86_400_000);
    const tz = 'Asia/Kolkata';
    const monthKey = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).format(d).slice(0, 7);
    const months: string[] = [];
    const now = new Date();
    for (let i = 5; i >= 0; i -= 1) months.push(monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 15))));
    const since = new Date(`${months[0]}-01T00:00:00+05:30`);
    const effective = { $cond: [{ $and: [{ $eq: ['$status', 'Active'] }, { $lt: ['$endDate', today] }] }, 'Expired', '$status'] };

    const [facets] = await Policy.aggregate<{
      status: { _id: PolicyStatus; count: number; premium: number }[];
      type: { _id: string; count: number; premium: number }[];
      monthly: { _id: string; count: number; premium: number }[];
    }>([
      {
        $facet: {
          status: [{ $group: { _id: effective, count: { $sum: 1 }, premium: { $sum: '$premiumPaise' } } }],
          type: [{ $group: { _id: '$type', count: { $sum: 1 }, premium: { $sum: '$premiumPaise' } } }],
          monthly: [
            { $match: { createdAt: { $gte: since } } },
            { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: tz } }, count: { $sum: 1 }, premium: { $sum: '$premiumPaise' } } },
          ],
        },
      },
    ]);
    const [renewalRows, recentRows] = await Promise.all([
      Policy.find({ status: 'Active', endDate: { $gte: today, $lte: in30 } }).select('-history').sort({ endDate: 1 }).limit(6).lean(),
      Policy.find().select('-history').sort({ createdAt: -1 }).limit(6).lean(),
    ]);
    const renewalsDue = await Policy.countDocuments({ status: 'Active', endDate: { $gte: today, $lte: in30 } });
    const ids = [...renewalRows, ...recentRows].map((r) => r.customerId);
    const customers = await Customer.find({ _id: { $in: ids } }).select('name phone').lean();
    const byId = new Map(customers.map((c) => [c._id.toString(), { _id: c._id, name: c.name, phone: c.phone }]));
    const row = (r: IPolicy) => ({
      _id: r._id, policyNumber: r.policyNumber, type: r.type, insurer: r.insurer, planName: r.planName,
      premiumPaise: r.premiumPaise, startDate: r.startDate, endDate: r.endDate, createdAt: r.createdAt,
      status: r.status, effectiveStatus: effectiveStatus(r), customer: byId.get(r.customerId.toString()) ?? null,
    });
    const byMonth = new Map(facets.monthly.map((m) => [m._id, m]));
    const totals = facets.status.reduce((t, s) => ({ count: t.count + s.count, premium: t.premium + s.premium }), { count: 0, premium: 0 });
    return {
      totals: { policies: totals.count, premiumPaise: totals.premium },
      byStatus: Object.fromEntries(facets.status.map((s) => [s._id, { count: s.count, premiumPaise: s.premium }])),
      byType: facets.type.map((t) => ({ type: t._id, count: t.count, premiumPaise: t.premium })).sort((a, b) => b.count - a.count),
      monthly: months.map((m) => ({ month: m, count: byMonth.get(m)?.count ?? 0, premiumPaise: byMonth.get(m)?.premium ?? 0 })),
      renewalsDue: { count: renewalsDue, policies: renewalRows.map((r) => row(r as IPolicy)) },
      recent: recentRows.map((r) => row(r as IPolicy)),
    };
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
    // Expired policies can still be corrected (e.g. after an upload); cancelled ones are closed.
    if (policy.status === 'Cancelled') throw ApiError.badRequest('Cancelled policies cannot be edited.', 'POLICY_CLOSED');
    const { startDate, endDate, insuranceCompanyId, companyPlanId, newInsuranceCompany, newCompanyPlan, ...rest } = input;
    const insurer = await resolveInsurer({ insuranceCompanyId, companyPlanId, newCompany: newInsuranceCompany, newPlan: newCompanyPlan }, userId);
    policy.set({ ...formValues(rest as Record<string, unknown>, rest.type ?? policy.type), ...insurer });
    if (startDate) policy.startDate = new Date(startDate);
    if (endDate) policy.endDate = new Date(endDate);
    checkDates(policy.startDate, policy.endDate);
    if (effectiveStatus(policy) === 'Active') assertCanActivate(policy);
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
    const tenantId = getContext()?.tenantId;
    if (tenantId) for (const d of policy.documents ?? []) await getDocumentStore().remove(tenantId.toString(), d.documentId).catch(() => undefined);
  }
}
