/**
 * Policy business logic for the current tenant.
 *
 * - The customer must exist in THIS organization (looked up through the tenant's own models, so an
 *   id from another organization is simply not found).
 * - Dates must make sense (end after start). A policy only becomes Active through the server's
 *   checks: required fields present and the end date not in the past.
 * - The only status change a user makes is activating a draft (POLICY_TRANSITIONS); an Active
 *   policy past its end date is reported
 *   as Expired (effectiveStatus), whatever the stored value. Lapsed / Cancelled stay on older records.
 * - Every change is appended to the policy's history (who, when, what).
 * - Delete is only for Draft policies without claims.
 * - Quota: each created policy takes one slot of the company's policy allowance (EntitlementService);
 *   creation is refused at 0 (POLICY_QUOTA_EXCEEDED) and deleting a policy gives nothing back.
 * - Agents see and touch only the policies assigned to them or their sub-agents (policyAccess.ts): every read, update,
 *   status change, export and the dashboard summary add that scope. The agent is set only through
 *   assignAgent() (an active agent of THIS company; recorded in the history and the audit log),
 *   except that a policy an agent saves from their own PDF upload is assigned to them.
 * - Agents add policies ONLY from a PDF they uploaded (extractionJobId; each upload used one of
 *   their policy credits), for a customer they can see; never by hand.
 */
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { indiaDay } from '../../../core/http/csv.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { getContext } from '../../../core/context/requestContext.js';
import * as EntitlementService from '../../platform/tenants/entitlements.service.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { IPolicy, PolicyStatus } from './policy.model.js';
import { CreatePolicyInput, ListPoliciesQuery, UpdatePolicyInput } from './policy.validation.js';
import * as ExtractionService from '../../platform/extractions/extraction.service.js';
import { getDocumentStore } from './policyDocuments.js';
import { ensureCompany, ensurePlan } from '../insurers/insurer.lookup.js';
import { CatalogInsurer } from '../../platform/masters/masters.model.js';
import { ensurePolicyTypeCodes, resolveTypeCode } from './policyTypes.js';
import { PolicyFilters } from './policy.validation.js';
import { assertObjectId, currentAgentId, policyScope } from './policyAccess.js';
import { assertCustomerAccess, familyScope } from '../customers/customerAccess.js';
import { ensureCodes } from '../codes/codes.js';
import { agentRefs, findAgentEntry } from '../agents/agent.directory.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { queueForDrive } from '../../platform/storage/driveDocuments.js';
import { openStored, removeStored } from '../../platform/storage/documentStorage.js';

/**
 * Status changes a user can make: only activating a draft. Expired is worked out from the end date
 * (effectiveStatus). Marking a policy Lapsed or Cancelled is not part of the workflow any more;
 * policies already Lapsed or Cancelled keep that status (nothing is changed automatically).
 */
export const POLICY_TRANSITIONS: Record<PolicyStatus, readonly PolicyStatus[]> = {
  Draft: ['Active'],
  Active: [],
  Lapsed: [],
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

const assertId = assertObjectId;
/** The policy as a document, within the member's scope (agents: only their own), or 404. */
const loadScoped = async (id: string) => {
  assertId(id);
  const policy = await tenantModels().Policy.findOne({ _id: new Types.ObjectId(id), ...policyScope() });
  if (!policy) throw ApiError.notFound('Policy not found');
  return policy;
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
const resolveInsurer = async (input: { insuranceCompanyId?: string | null; companyPlanId?: string | null; insurer?: string; planName?: string; newCompany?: string; newPlan?: string; catalogInsurerId?: string | null }, by?: Types.ObjectId) => {
  const { InsuranceCompany, CompanyPlan } = tenantModels();
  const out: { insuranceCompanyId?: Types.ObjectId | null; companyPlanId?: Types.ObjectId | null; insurer?: string; planName?: string } = {};
  // Not in the list yet (e.g. read from the PDF): use the record with that name, or add it.
  if (by && !input.insuranceCompanyId && input.newCompany) {
    const company = await ensureCompany(input.newCompany, by, input.catalogInsurerId);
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
export const create = async (input: CreatePolicyInput, userId: Types.ObjectId) => {
  const { Policy, Customer } = tenantModels();
  if (!(await Customer.exists({ _id: new Types.ObjectId(input.customerId) }))) throw ApiError.badRequest('Customer not found in this organization.', 'CUSTOMER_NOT_FOUND');
  const agentId = currentAgentId();
  if (agentId) {
    if (!input.extractionJobId) throw ApiError.forbidden('Agents add policies by uploading the policy PDF.', 'AGENT_UPLOAD_ONLY');
    try {
      await assertCustomerAccess(input.customerId);
    } catch {
      throw ApiError.badRequest('Customer not found in this organization.', 'CUSTOMER_NOT_FOUND');
    }
  }
  const startDate = new Date(input.startDate);
  const endDate = new Date(input.endDate);
  checkDates(startDate, endDate);
  const { activate, extractionJobId, insuranceCompanyId, companyPlanId, newInsuranceCompany, newCompanyPlan, catalogInsurerId, insuranceTypeCode, ...rest } = input;
  const insurer = await resolveInsurer({ insuranceCompanyId, companyPlanId, insurer: rest.insurer, planName: rest.planName, newCompany: newInsuranceCompany, newPlan: newCompanyPlan, catalogInsurerId }, userId);
  const fields = { ...formValues(rest as Record<string, unknown>, rest.type), ...insurer };
  (fields as Record<string, unknown>).insuranceTypeCode = await resolveTypeCode(rest.type, (fields as { details?: Record<string, unknown> }).details, insuranceTypeCode);
  if (!fields.insurer) throw ApiError.badRequest('Choose or enter the insurance company.', 'INSURER_REQUIRED');
  const draft = { ...fields, startDate, endDate, customerId: new Types.ObjectId(input.customerId), ...(agentId ? { agentId } : {}) } as unknown as Record<string, unknown> & Pick<IPolicy, 'endDate' | 'insurer' | 'sumInsuredPaise' | 'premiumPaise'>;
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
    documentId = extraction.documentId;
    if (!documentId) {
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
    }
    const job = extraction.job;
    // Google Drive (when connected): the PDF stays on the server and is queued for the background copy.
    const driveSync = await queueForDrive('policy_document');
    draft.documents = [{ documentId, fileName: job.file.name, sizeBytes: job.file.sizeBytes, sha256: job.file.sha256, pages: job.pages?.original ?? null, uploadedAt: job.createdAt, uploadedBy: userId, ...(driveSync ? { driveSync } : {}) }];
    draft.source = { extractionJobId: job._id };
  }

  // Policy quota: one slot per created policy, taken atomically BEFORE the policy is written.
  // It is given back only if the policy could not be created; deleting a policy later does not.
  const undo = async () => {
    // The draft's own document stays for the next try; only a copy made for this save is removed.
    if (documentId && documentId !== extraction?.documentId) await getDocumentStore().remove(tenantId.toString(), documentId).catch(() => undefined);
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
};

/** A document attached to a policy of this company, as a stream (or 404). */
export const document = async (id: string, documentId: string) => {
  assertId(id);
  const { Policy } = tenantModels();
  const policy = await Policy.findOne({ _id: new Types.ObjectId(id), ...policyScope() }).select('documents').lean();
  const doc = policy?.documents?.find((d) => d.documentId === documentId);
  const tenantId = getContext()?.tenantId;
  if (!policy || !doc || !tenantId) throw ApiError.notFound('Document not found');
  const stream = await openStored(doc, doc.documentId, () => getDocumentStore().open(tenantId.toString(), doc.documentId));
  if (!stream) throw ApiError.notFound('Document file not found');
  return { doc, stream };
};

const DAY_MS = 86_400_000;
/** [from, to] inclusive days -> a Date range (policy dates are stored as UTC midnight of the day). */
const dayRange = (from?: string, to?: string) => {
  const range: Record<string, Date> = {};
  if (from) range.$gte = new Date(from);
  if (to) range.$lt = new Date(new Date(to).getTime() + DAY_MS);
  return Object.keys(range).length ? range : null;
};

/** "2025-26" -> 1 April 2025 (inclusive) to 1 April 2026 (exclusive). */
export const financialYear = (fy: string) => {
  const [a, b] = fy.split('-').map(Number);
  if ((a + 1) % 100 !== b) throw ApiError.badRequest('Financial year must look like 2025-26.', 'INVALID_FY');
  return { $gte: new Date(Date.UTC(a, 3, 1)), $lt: new Date(Date.UTC(a + 1, 3, 1)) };
};

/** The Mongo filter for the list / export filters, always within the member's policy scope. */
export const buildFilter = async (q: PolicyFilters): Promise<Record<string, unknown>> => {
  const { Customer } = tenantModels();
  const and: Record<string, unknown>[] = [policyScope()];
  if (q.status === 'Expired') and.push({ $or: [{ status: 'Expired' }, { status: 'Active', endDate: { $lt: startOfToday() } }] });
  else if (q.status === 'Active') and.push({ status: 'Active', endDate: { $gte: startOfToday() } });
  else if (q.status) and.push({ status: q.status });
  if (q.type) and.push({ type: q.type });
  if (q.insuranceType) and.push({ insuranceTypeCode: q.insuranceType });
  if (q.insurerGroupId) {
    const insurers = await CatalogInsurer.find({ groupId: new Types.ObjectId(q.insurerGroupId) }).select('_id').lean();
    const ids = (await tenantModels().InsuranceCompany.find({ catalogInsurerId: { $in: insurers.map((i) => i._id) } }).select('_id').lean()).map((c) => c._id);
    and.push({ insuranceCompanyId: { $in: ids } });
  }
  if (q.customerId) and.push({ customerId: new Types.ObjectId(q.customerId) });
  if (q.insuranceCompanyId) and.push({ insuranceCompanyId: new Types.ObjectId(q.insuranceCompanyId) });
  if (q.familyGroupId) and.push({ familyGroupId: new Types.ObjectId(q.familyGroupId) });
  if (q.agentId) and.push({ agentId: q.agentId === 'none' ? null : new Types.ObjectId(q.agentId) });
  if (q.subProduct) and.push({ $or: ['health_cover_type', 'motor_cover_type', 'vehicle_category', 'life_plan_category', 'policy_category'].map((k) => ({ [`details.${k}`]: q.subProduct })) });
  if (q.imd) {
    const rx = new RegExp(escapeRegex(q.imd.trim()), 'i');
    and.push({ $or: [{ imdName: rx }, { 'intermediary.name': rx }, { 'intermediary.code': rx }] });
  }
  for (const [field, from, to] of [['issueDate', q.issueFrom, q.issueTo], ['startDate', q.startFrom, q.startTo], ['endDate', q.endFrom, q.endTo]] as const) {
    const range = dayRange(from, to);
    if (range) and.push({ [field]: range });
  }
  if (q.fy) {
    const fy = financialYear(q.fy);
    and.push({ $or: [{ issueDate: fy }, { issueDate: null, startDate: fy }] });
  }
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    // Also the customer's name (My Policies searches by insured name too).
    const named = await Customer.find({ $or: [{ name: rx }, { code: rx }] }).select('_id').limit(200).lean();
    // ... and the group code of the policy or of its customer.
    const groups = await tenantModels().FamilyGroup.find({ ...familyScope(), code: rx }).select('members.customerId').limit(200).lean();
    const inGroups = groups.flatMap((g) => g.members.map((m) => m.customerId)).filter((x): x is Types.ObjectId => !!x);
    and.push({ $or: [{ policyNumber: rx }, { insurer: rx }, { planName: rx }, { 'insuredPersons.name': rx }, ...(groups.length ? [{ familyGroupId: { $in: groups.map((g) => g._id) } }, { customerId: { $in: inGroups } }] : []), ...(named.length ? [{ customerId: { $in: named.map((c) => c._id) } }] : [])] });
  }
  const used = and.filter((c) => Object.keys(c).length);
  return used.length ? { $and: used } : {};
};

type Row = Pick<IPolicy, 'customerId' | 'status' | 'endDate'> & { agentId?: Types.ObjectId | null; familyGroupId?: Types.ObjectId | null };

/** Customer, agent and family group of each row (names only). */
const decorate = async <T extends Row>(rows: T[]) => {
  const { Customer, FamilyGroup } = tenantModels();
  const groupIds = rows.map((r) => r.familyGroupId).filter((g): g is Types.ObjectId => !!g);
  const [customers, agents, groups] = await Promise.all([
    Customer.find({ _id: { $in: rows.map((r) => r.customerId) } }).select('name code email phone').lean(),
    agentRefs(rows.map((r) => r.agentId)),
    groupIds.length ? FamilyGroup.find({ _id: { $in: groupIds } }).select('name code').lean() : Promise.resolve([]),
  ]);
  const byId = new Map(customers.map((c) => [c._id.toString(), { _id: c._id, name: c.name, code: c.code ?? null, email: c.email, phone: c.phone }]));
  const groupById = new Map(groups.map((g) => [g._id.toString(), { _id: g._id, name: g.name, code: g.code ?? null }]));
  return rows.map((r) => ({
    ...present(r),
    customer: byId.get(r.customerId.toString()) ?? null,
    agent: r.agentId ? (agents.get(r.agentId.toString()) ?? null) : null,
    familyGroup: r.familyGroupId ? (groupById.get(r.familyGroupId.toString()) ?? null) : null,
  }));
};

/** Order of the status the list SHOWS (effectiveStatus: an Active policy past its end date is Expired). */
const STATUS_ORDER: Record<string, number> = { Draft: 0, Active: 1, Expired: 2, Lapsed: 3, Cancelled: 4 };

/**
 * Status column sort: the shown status is worked out from status + end date, so it is not stored.
 * Reads only id, status, end date and creation date of every matching policy (same scope and
 * filters), sorts those, then loads the one page. Fine for tens of thousands of policies.
 */
const listByStatus = async (filter: Record<string, unknown>, q: ListPoliciesQuery, skip: number) => {
  const { Policy } = tenantModels();
  const keys = await Policy.find(filter).select('_id status endDate createdAt').lean();
  const dir = q.sortDir === 'desc' ? -1 : 1;
  keys.sort((a, b) => dir * ((STATUS_ORDER[effectiveStatus(a)] ?? 9) - (STATUS_ORDER[effectiveStatus(b)] ?? 9)) || b.createdAt.getTime() - a.createdAt.getTime());
  const ids = keys.slice(skip, skip + q.limit).map((k) => k._id);
  const found = await Policy.find({ _id: { $in: ids } }).select('-history').lean();
  const byId = new Map(found.map((p) => [p._id.toString(), p]));
  const rows = ids.map((id) => byId.get(id.toString())).filter((p): p is NonNullable<typeof p> => !!p);
  const policies = await decorate(rows);
  return { policies, total: keys.length, page: q.page, limit: q.limit, totalPages: Math.ceil(keys.length / q.limit) };
};

export const list = async (q: ListPoliciesQuery) => {
  await Promise.all([ensurePolicyTypeCodes(), ensureCodes()]);
  const { Policy } = tenantModels();
  const filter = await buildFilter(q);
  const skip = (q.page - 1) * q.limit;
  if (q.sortBy === 'status') return listByStatus(filter, q, skip);
  // Column sort (case-insensitive, numbers in policy numbers compared as numbers); default newest first.
  const found = q.sortBy
    ? Policy.find(filter).sort({ [q.sortBy]: q.sortDir === 'desc' ? -1 : 1, _id: 1 }).collation({ locale: 'en', strength: 2, numericOrdering: true })
    : Policy.find(filter).sort({ createdAt: -1 });
  const [rows, total] = await Promise.all([
    found.select('-history').skip(skip).limit(q.limit).lean(),
    Policy.countDocuments(filter),
  ]);
  const policies = await decorate(rows);
  return { policies, total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
};

export const EXPORT_LIMIT = 10_000;
const rupees = (paise?: number | null) => (paise === null || paise === undefined ? '' : (paise / 100).toFixed(2));
const day = indiaDay;

/** The filtered policies as spreadsheet rows (header first), in the table's order; at most EXPORT_LIMIT rows. */
export const exportRows = async (q: PolicyFilters): Promise<{ rows: (string | number)[][]; truncated: boolean }> => {
  await ensurePolicyTypeCodes();
  const { Policy } = tenantModels();
  const filter = await buildFilter(q);
  // The shown status is worked out, so that sort is done here (same order as the table).
  const dir = q.sortDir === 'desc' ? -1 : 1;
  const query = q.sortBy && q.sortBy !== 'status' ? Policy.find(filter).sort({ [q.sortBy]: dir, _id: 1 }).collation({ locale: 'en', strength: 2, numericOrdering: true }) : Policy.find(filter).sort({ createdAt: -1 });
  let found = await query.select('-history -documents').limit(q.sortBy === 'status' ? 0 : EXPORT_LIMIT + 1).lean();
  const truncated = found.length > EXPORT_LIMIT;
  // Sorted before the file is cut, so a very long list keeps the rows the table shows first.
  if (q.sortBy === 'status') found = found.sort((a, b) => dir * ((STATUS_ORDER[effectiveStatus(a)] ?? 9) - (STATUS_ORDER[effectiveStatus(b)] ?? 9)) || b.createdAt.getTime() - a.createdAt.getTime());
  const policies = await decorate(found.slice(0, EXPORT_LIMIT));
  const header = ['Policy number', 'Insured name', 'Mobile', 'Email', 'Insurance company', 'Product', 'Sub-product', 'Plan', 'Plan type', 'Status', 'Agent', 'Agent code', 'Broker', 'IMD name', 'TPA', 'Reference by', 'Family group', 'Sum insured', 'Net premium', 'Gross premium', 'OD premium', 'Add-on premium', 'Registration number', 'Issue date', 'Start date', 'End date', 'Created'];
  const rows = policies.map((p) => {
    const d = (p.details ?? {}) as Record<string, string | number>;
    return [
      p.policyNumber, p.customer?.name ?? '', p.customer?.phone ?? '', p.customer?.email ?? '', p.insurer, p.type,
      String(d.health_cover_type ?? d.motor_cover_type ?? d.policy_category ?? ''), p.planName ?? '', p.planType ?? '', p.effectiveStatus,
      p.agent?.name ?? '', p.agent?.agentCode ?? '', p.intermediary?.name ?? '', p.imdName ?? '', p.tpaName ?? '', p.referenceBy ?? '', p.familyGroup?.name ?? '',
      rupees(p.sumInsuredPaise), rupees(p.netPremiumPaise), rupees(p.premiumPaise), rupees(p.odPremiumPaise), rupees(p.addonPremiumPaise),
      String(d.registration_number ?? ''), day(p.issueDate), day(p.startDate), day(p.endDate), day(p.createdAt),
    ];
  });
  return { rows: [header, ...rows], truncated };
};

/**
 * Dashboard overview of this workspace's policies (real data only): counts and premium by
 * effective status and by type, policies added per month (last 6 months, India time), renewals
 * due in the next 30 days and the latest policies. Amounts are paise.
 */
export const summary = async () => {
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

  const scope = policyScope();
  const [facets] = await Policy.aggregate<{
    status: { _id: PolicyStatus; count: number; premium: number }[];
    type: { _id: string; count: number; premium: number }[];
    monthly: { _id: string; count: number; premium: number }[];
  }>([
    { $match: scope },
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
    Policy.find({ ...scope, status: 'Active', endDate: { $gte: today, $lte: in30 } }).select('-history').sort({ endDate: 1 }).limit(6).lean(),
    Policy.find(scope).select('-history').sort({ createdAt: -1 }).limit(6).lean(),
  ]);
  const renewalsDue = await Policy.countDocuments({ ...scope, status: 'Active', endDate: { $gte: today, $lte: in30 } });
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
};

export const getById = async (id: string) => {
  assertId(id);
  await ensureCodes();
  const { Policy, Claim } = tenantModels();
  const policy = await Policy.findOne({ _id: new Types.ObjectId(id), ...policyScope() }).lean();
  if (!policy) throw ApiError.notFound('Policy not found');
  const [[decorated], claimCount, agents] = await Promise.all([
    decorate([policy]),
    Claim.countDocuments({ policyId: policy._id }),
    agentRefs((policy.history ?? []).filter((h) => h.action === 'agent_assigned').flatMap((h) => [h.from, h.to].map((v) => (v && Types.ObjectId.isValid(v) ? new Types.ObjectId(v) : null)))),
  ]);
  const [withUsers] = await attachUsers([{ ...decorated }], ['createdBy', 'updatedBy']);
  const name = (v?: string | null) => (v ? agents.get(v)?.name ?? 'Former member' : null);
  // Who had the policy before and after each assignment, with names (assignment history).
  const agentHistory = await attachUsers(
    (policy.history ?? []).filter((h) => h.action === 'agent_assigned').map((h) => ({ at: h.at, by: h.by, from: h.from ?? null, fromName: name(h.from), to: h.to ?? null, toName: name(h.to) })).reverse(),
    ['by']
  );
  // The policyholder's own group, for a policy that is not linked to one itself.
  const own = decorated.familyGroup ? null : await tenantModels().FamilyGroup.findOne({ ...familyScope(), 'members.customerId': policy.customerId }).select('name code').lean();
  return { ...(withUsers as typeof decorated), claimCount, agentHistory, customerGroup: own ? { _id: own._id, name: own.name, code: own.code ?? null } : null };
};

/**
 * Agents may correct their own policies (policies.update) but never the premium figures, the
 * insurer, the policyholder or the policy number: those stay with the company's staff.
 */
const AGENT_LOCKED = [
  'premiumPaise', 'netPremiumPaise', 'sumInsuredPaise', 'odPremiumPaise', 'tpPremiumPaise', 'addonPremiumPaise', 'basePremiumPaise', 'gstPaise', 'gstPercent',
  'stampDutyPaise', 'maturityAmountPaise', 'premiumFrequency', 'payInInstalments', 'insurer', 'insuranceCompanyId', 'newInsuranceCompany', 'catalogInsurerId', 'customerId', 'policyNumber', 'addons',
];
const same = (a: unknown, b: unknown) => {
  const norm = (v: unknown): unknown => (v instanceof Types.ObjectId ? v.toString() : v === undefined ? null : v);
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
};
/** Refuses an agent's change to a locked field (sending the unchanged value, as the form does, is fine). */
const assertAgentMayUpdate = (input: Record<string, unknown>, policy: Record<string, unknown>) => {
  if (!getContext()?.agentId) return;
  const locked = AGENT_LOCKED.filter((k) => {
    if (input[k] === undefined) return false;
    if (k === 'newInsuranceCompany' || k === 'catalogInsurerId') return !!input[k];
    if (k === 'addons') return !same((input.addons as { name: string; premiumPaise?: number | null }[] | null)?.map((a) => [a.name, a.premiumPaise ?? null]) ?? [], ((policy.addons as { name: string; premiumPaise?: number | null }[] | null) ?? []).map((a) => [a.name, a.premiumPaise ?? null]));
    return !same(input[k], policy[k]);
  });
  if (locked.length) throw ApiError.forbidden(`Agents can't change ${locked.join(', ')}. Ask your company to change it.`, 'AGENT_FIELD_LOCKED');
};

const NOT_TRACKED = new Set(['updatedBy', 'updatedAt', 'history', 'documents', 'insuranceCompanyId', 'companyPlanId', '__v']);
/** A field's value as short text for the history (amounts in rupees, dates as days). */
const asText = (field: string, v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (field.endsWith('Paise') && typeof v === 'number') return `₹${(v / 100).toLocaleString('en-IN')}`;
  if (field === 'insuredPersons' || field === 'addons') return (v as { name: string }[]).map((x) => x.name).join(', ').slice(0, 300) || null;
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== null && x !== undefined && x !== '').map(([k, x]) => `${k.replace(/_/g, ' ')}: ${x instanceof Date ? x.toISOString().slice(0, 10) : String(x)}`).join(', ').slice(0, 300) || null;
  return String(v).slice(0, 300);
};
/** What an edit changed, field by field (type details one by one). */
const changesBetween = (before: Record<string, unknown>, after: Record<string, unknown>) => {
  const out: { field: string; from: string | null; to: string | null }[] = [];
  const compare = (field: string, a: unknown, b: unknown) => {
    const [from, to] = [asText(field, a), asText(field, b)];
    if (from !== to) out.push({ field: field.replace(/Paise$/, '').slice(0, 60), from, to });
  };
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (NOT_TRACKED.has(k)) continue;
    if (k !== 'details') {
      compare(k, before[k], after[k]);
      continue;
    }
    const [a, b] = [(before.details ?? {}) as Record<string, unknown>, (after.details ?? {}) as Record<string, unknown>];
    for (const d of new Set([...Object.keys(a), ...Object.keys(b)])) compare(d, a[d], b[d]);
  }
  return out.slice(0, 60);
};

export const update = async (id: string, input: UpdatePolicyInput, userId: Types.ObjectId) => {
  const policy = await loadScoped(id);
  // Expired policies can still be corrected (e.g. after an upload); cancelled ones are closed.
  if (policy.status === 'Cancelled') throw ApiError.badRequest('Cancelled policies cannot be edited.', 'POLICY_CLOSED');
  const { startDate, endDate, insuranceCompanyId, companyPlanId, newInsuranceCompany, newCompanyPlan, catalogInsurerId, insuranceTypeCode, ...rest } = input;
  const before = policy.toObject() as unknown as Record<string, unknown>;
  assertAgentMayUpdate(input as Record<string, unknown>, before);
  const insurer = await resolveInsurer({ insuranceCompanyId, companyPlanId, newCompany: newInsuranceCompany, newPlan: newCompanyPlan, catalogInsurerId }, userId);
  policy.set({ ...formValues(rest as Record<string, unknown>, rest.type ?? policy.type), ...insurer });
  if (insuranceTypeCode !== undefined || rest.type !== undefined || rest.details !== undefined) {
    policy.insuranceTypeCode = await resolveTypeCode(policy.type, policy.details as Record<string, unknown> | null, insuranceTypeCode ?? (rest.type !== undefined || rest.details !== undefined ? null : policy.insuranceTypeCode));
  }
  if (startDate) policy.startDate = new Date(startDate);
  if (endDate) policy.endDate = new Date(endDate);
  checkDates(policy.startDate, policy.endDate);
  if (effectiveStatus(policy) === 'Active') assertCanActivate(policy);
  policy.updatedBy = userId;
  const changes = changesBetween(before, policy.toObject() as unknown as Record<string, unknown>);
  policy.history.push({ at: new Date(), by: userId, action: 'updated', from: null, to: null, ...(changes.length ? { changes } : {}) });
  await policy.save();
  return present(policy.toJSON() as IPolicy);
};

export const changeStatus = async (id: string, to: PolicyStatus, userId: Types.ObjectId) => {
  const policy = await loadScoped(id);
  const from = effectiveStatus(policy);
  if (!POLICY_TRANSITIONS[from].includes(to)) throw ApiError.badRequest(`A ${from} policy cannot become ${to}.`, 'INVALID_TRANSITION');
  if (to === 'Active') assertCanActivate(policy);
  policy.status = to;
  policy.updatedBy = userId;
  policy.history.push({ at: new Date(), by: userId, action: 'status', from, to });
  await policy.save();
  return present(policy.toJSON() as IPolicy);
};

export const remove = async (id: string) => {
  assertId(id);
  const { Policy, Claim, FollowUp, Commission } = tenantModels();
  const policy = await Policy.findOne({ _id: new Types.ObjectId(id), ...policyScope() }).lean();
  if (!policy) throw ApiError.notFound('Policy not found');
  if (policy.status !== 'Draft') throw ApiError.badRequest('Only draft policies can be deleted.', 'POLICY_NOT_DRAFT');
  if (await Claim.exists({ policyId: policy._id })) throw ApiError.conflict('This policy has claims.', 'POLICY_HAS_CLAIMS');
  // Commission records are financial history: a policy with any is cancelled instead of deleted.
  if (await Commission.exists({ policyId: policy._id })) throw ApiError.conflict('This policy has commission records, so it is kept (it cannot be deleted).', 'POLICY_HAS_COMMISSIONS');
  await Policy.deleteOne({ _id: policy._id });
  await FollowUp.deleteMany({ policyId: policy._id });
  // Notes and files stay with the customer; they are no longer about a policy.
  const { CustomerNote, CustomerFile, RenewalRecord } = tenantModels();
  await RenewalRecord.deleteMany({ policyId: policy._id });
  await CustomerNote.updateMany({ policyId: policy._id }, { $set: { policyId: null, followUpId: null } }, { timestamps: false });
  await CustomerFile.updateMany({ policyId: policy._id }, { $set: { policyId: null } }, { timestamps: false });
  const tenantId = getContext()?.tenantId;
  // Server copies are removed as before; copies in the agency's Google Drive go to its Drive trash.
  if (tenantId) for (const d of policy.documents ?? []) await removeStored(d, () => getDocumentStore().remove(tenantId.toString(), d.documentId)).catch(() => undefined);
};

/**
 * Assigns the policy to one of THIS company's agents (agentId), or removes the agent (null).
 * - The agent must be an ACTIVE agent of this company (a login agent or an Agent Master record,
 *   agent.directory.ts): an inactive agent is refused (AGENT_INACTIVE); anyone else, including an
 *   agent of another company, is "not found".
 * - Agents can't assign policies (to themselves or anyone), whatever their permissions.
 * - Each change is added to the policy's history (from / to agent ids, who, when) and the audit log.
 */
export const assignAgent = async (id: string, agentId: string | null, actorId: Types.ObjectId) => {
  if (getContext()?.agentId) throw ApiError.forbidden('Agents cannot assign policies.', 'AGENT_CANNOT_ASSIGN');
  const policy = await loadScoped(id);
  if (policy.status === 'Cancelled') throw ApiError.badRequest('Cancelled policies cannot be reassigned.', 'POLICY_CLOSED');
  const tenantId = getContext()!.tenantId!;
  let next: Types.ObjectId | null = null;
  if (agentId) {
    assertId(agentId, 'agent');
    const agent = await findAgentEntry(new Types.ObjectId(agentId));
    if (!agent) throw ApiError.badRequest('Agent not found in this organization.', 'AGENT_NOT_FOUND');
    if (agent.status !== 'active') throw ApiError.badRequest('This agent is inactive. Activate them before assigning policies.', 'AGENT_INACTIVE');
    next = agent.id;
  }
  const previous = policy.agentId ?? null;
  if ((previous && next && previous.equals(next)) || (!previous && !next)) return getById(id);
  policy.agentId = next;
  policy.updatedBy = actorId;
  policy.history.push({ at: new Date(), by: actorId, action: 'agent_assigned', from: previous?.toString() ?? null, to: next?.toString() ?? null });
  await policy.save();
  await AuditService.record({
    actor: { kind: 'user', id: actorId.toString() },
    action: next ? 'tenant.policy.agent_assigned' : 'tenant.policy.agent_removed',
    resourceType: 'Policy',
    resourceId: policy._id.toString(),
    metadata: { tenantId: tenantId.toString(), from: previous?.toString() ?? null, to: next?.toString() ?? null },
  });
  return getById(id);
};
