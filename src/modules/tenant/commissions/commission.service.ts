/**
 * Commission business logic for the current tenant.
 *
 * - A commission belongs to one policy the member can see (policyAccess.ts); its agent, product,
 *   insurer and policy number are copied from the policy when it is created (and refreshed while it
 *   is still Pending), so later policy changes don't rewrite approved or paid records.
 * - The amounts are always calculated here (commission.calc.ts), never taken from the client.
 * - Only Pending records can be edited. Status changes follow STATUS_FLOW; Paid and Cancelled are
 *   final. Every change is added to the record's history and the audit log.
 * - Agents (read only) see only commission records with their own agent id.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { escapeRegex } from '../../../core/validation/common.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { IPolicy } from '../policies/policy.model.js';
import { assertObjectId, currentAgentId, findAccessiblePolicy } from '../policies/policyAccess.js';
import { agentRefs } from '../agents/agent.directory.js';
import { CommissionStatus, ICommission } from './commission.model.js';
import { calculate, percentToBp } from './commission.calc.js';
import { CommissionFilters, CommissionStatusInput, CreateCommissionInput, ListCommissionsQuery, UpdateCommissionInput } from './commission.validation.js';

export const STATUS_FLOW: Record<CommissionStatus, readonly CommissionStatus[]> = {
  Pending: ['Approved', 'Cancelled'],
  Approved: ['Paid', 'Cancelled', 'Pending'],
  Paid: [],
  Cancelled: [],
};

/** Agents only see their own records. */
const scope = (): Record<string, unknown> => {
  const agentId = currentAgentId();
  return agentId ? { agentId } : {};
};

const audit = (actorId: Types.ObjectId, action: string, c: Pick<ICommission, '_id' | 'policyId'>, metadata: Record<string, unknown> = {}) =>
  AuditService.record({
    actor: { kind: 'user', id: actorId.toString() },
    action: `tenant.commission.${action}`,
    resourceType: 'Commission',
    resourceId: c._id.toString(),
    metadata: { tenantId: getContext()?.tenantId?.toString(), policyId: c.policyId.toString(), ...metadata },
  });

/** The policy's premium for a basis (Net / Gross / OD), or an error when it isn't recorded. */
export const premiumFor = (policy: Pick<IPolicy, 'premiumPaise' | 'netPremiumPaise' | 'odPremiumPaise' | 'type'>, basis: string): number => {
  if (basis === 'Gross') return policy.premiumPaise;
  if (basis === 'OD') {
    if (policy.type !== 'Motor') throw ApiError.badRequest('OD premium applies to Motor policies only.', 'INVALID_BASIS');
    if (policy.odPremiumPaise == null) throw ApiError.badRequest('This policy has no OD premium recorded. Enter the premium amount.', 'PREMIUM_MISSING');
    return policy.odPremiumPaise;
  }
  if (policy.netPremiumPaise == null) throw ApiError.badRequest('This policy has no net premium recorded. Enter the premium amount.', 'PREMIUM_MISSING');
  return policy.netPremiumPaise;
};

const bpOf = (percent: number | undefined, label: string) => {
  if (percent === undefined) return undefined;
  const bp = percentToBp(percent);
  if (bp === null) throw ApiError.badRequest(`${label} must be from 0 to 100, with at most 2 decimals.`);
  return bp;
};

/** Calculation fields of a record from its inputs (all amounts computed here). */
const figures = (policy: IPolicy, v: { premiumBasis: ICommission['premiumBasis']; premiumPaise?: number; calculation: 'Percentage' | 'Fixed'; rateBp?: number | null; fixedPaise?: number | null; tdsBp: number }) => {
  const premiumPaise = v.premiumPaise ?? premiumFor(policy, v.premiumBasis);
  const rateBp = v.calculation === 'Percentage' ? (v.rateBp ?? 0) : null;
  const fixedPaise = v.calculation === 'Fixed' ? (v.fixedPaise ?? 0) : null;
  const result = calculate({ premiumPaise, calculation: v.calculation, rateBp, fixedPaise, tdsBp: v.tdsBp });
  return { premiumBasis: v.premiumBasis, premiumPaise, calculation: v.calculation, rateBp, fixedPaise, tdsBp: v.tdsBp, ...result };
};

const snapshot = (policy: IPolicy) => ({ policyNumber: policy.policyNumber, agentId: policy.agentId ?? null, product: policy.type, insurer: policy.insurer, insuranceCompanyId: policy.insuranceCompanyId ?? null });

const present = async (rows: ICommission[]) => {
  const agents = await agentRefs(rows.map((r) => r.agentId));
  const withUsers = await attachUsers(rows.map((r) => ({ ...r })), ['createdBy', 'approvedBy', 'paidBy', 'cancelledBy']);
  return withUsers.map((r) => ({ ...r, agent: r.agentId ? (agents.get(r.agentId.toString()) ?? null) : null }));
};

/** Agents never change commission records (their role can't be granted commissions.manage either). */
const assertNotAgent = () => {
  if (currentAgentId()) throw ApiError.forbidden('Agents cannot change commission records.', 'PERMISSION_REQUIRED');
};

const loadScoped = async (id: string) => {
  assertNotAgent();
  assertObjectId(id, 'commission');
  const record = await tenantModels().Commission.findOne({ _id: new Types.ObjectId(id), ...scope() });
  if (!record) throw ApiError.notFound('Commission not found');
  return record;
};

export const create = async (input: CreateCommissionInput, actorId: Types.ObjectId) => {
  assertNotAgent();
  const policy = (await findAccessiblePolicy(input.policyId)) as IPolicy;
  if (policy.status === 'Cancelled') throw ApiError.badRequest('Cancelled policies cannot get a commission.', 'POLICY_CLOSED');
  const values = figures(policy, {
    premiumBasis: input.premiumBasis,
    premiumPaise: input.premiumPaise,
    calculation: input.calculation,
    rateBp: bpOf(input.ratePercent, 'The commission percentage'),
    fixedPaise: input.fixedPaise,
    tdsBp: bpOf(input.tdsPercent, 'TDS') ?? 0,
  });
  try {
    const doc = await tenantModels().Commission.create({
      policyId: policy._id,
      ...snapshot(policy),
      ...values,
      notes: input.notes || null,
      status: 'Pending',
      isOpen: true,
      createdBy: actorId,
      updatedBy: actorId,
      history: [{ at: new Date(), by: actorId, action: 'created', from: null, to: 'Pending' }],
    });
    await audit(actorId, 'created', doc, { payoutPaise: doc.payoutPaise });
    return get(doc._id.toString());
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw ApiError.conflict('This policy already has a commission record. Edit it, or cancel it first.', 'COMMISSION_EXISTS');
    throw error;
  }
};

export const update = async (id: string, input: UpdateCommissionInput, actorId: Types.ObjectId) => {
  const record = await loadScoped(id);
  if (record.status !== 'Pending') throw ApiError.badRequest(`A ${record.status.toLowerCase()} commission cannot be edited.`, 'COMMISSION_LOCKED');
  const policy = (await findAccessiblePolicy(record.policyId.toString())) as IPolicy;
  const calculation = input.calculation ?? record.calculation;
  const basis = input.premiumBasis ?? record.premiumBasis;
  // A new basis without an amount uses the policy's premium for that basis.
  const premiumPaise = input.premiumPaise ?? (input.premiumBasis && input.premiumBasis !== record.premiumBasis ? undefined : record.premiumPaise);
  if (calculation === 'Percentage' && input.ratePercent === undefined && record.rateBp == null) throw ApiError.badRequest('Enter the commission percentage.');
  if (calculation === 'Fixed' && input.fixedPaise === undefined && record.fixedPaise == null) throw ApiError.badRequest('Enter the commission amount.');
  const before = { commissionPaise: record.commissionPaise, payoutPaise: record.payoutPaise };
  record.set({
    ...snapshot(policy),
    ...figures(policy, {
      premiumBasis: basis,
      premiumPaise,
      calculation,
      rateBp: bpOf(input.ratePercent, 'The commission percentage') ?? record.rateBp,
      fixedPaise: input.fixedPaise ?? record.fixedPaise,
      tdsBp: bpOf(input.tdsPercent, 'TDS') ?? record.tdsBp,
    }),
    ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
    updatedBy: actorId,
  });
  record.history.push({ at: new Date(), by: actorId, action: 'updated', from: String(before.payoutPaise), to: String(record.payoutPaise) });
  await record.save();
  await audit(actorId, 'updated', record, { before, after: { commissionPaise: record.commissionPaise, payoutPaise: record.payoutPaise } });
  return get(id);
};

export const changeStatus = async (id: string, input: CommissionStatusInput, actorId: Types.ObjectId) => {
  const record = await loadScoped(id);
  const from = record.status;
  const to = input.status;
  if (!STATUS_FLOW[from].includes(to)) throw ApiError.badRequest(`A ${from} commission cannot become ${to}.`, 'INVALID_TRANSITION');
  const now = new Date();
  if (to === 'Approved') record.set({ approvedAt: now, approvedBy: actorId });
  if (to === 'Pending') record.set({ approvedAt: null, approvedBy: null });
  if (to === 'Paid') {
    const paidAt = input.paidOn ? new Date(input.paidOn) : now;
    if (paidAt.getTime() > now.getTime()) throw ApiError.badRequest('The payment date cannot be in the future.');
    record.set({ paidAt, paidBy: actorId, paymentReference: input.paymentReference || null });
  }
  if (to === 'Cancelled') record.set({ cancelledAt: now, cancelledBy: actorId, cancelReason: input.reason || null, isOpen: false });
  record.status = to;
  record.updatedBy = actorId;
  record.history.push({ at: now, by: actorId, action: 'status', from, to });
  await record.save();
  await audit(actorId, `status.${to.toLowerCase()}`, record, { from, to });
  return get(id);
};

export const get = async (id: string) => {
  assertObjectId(id, 'commission');
  const record = await tenantModels().Commission.findOne({ _id: new Types.ObjectId(id), ...scope() }).lean();
  if (!record) throw ApiError.notFound('Commission not found');
  const [out] = await present([record as ICommission]);
  const history = await attachUsers((record.history ?? []).map((h) => ({ ...h })).reverse(), ['by']);
  return { ...out, history };
};

/** Every commission record of one policy (newest first), the open one included. */
export const forPolicy = async (policyId: string) => {
  const policy = await findAccessiblePolicy(policyId, '_id');
  const rows = await tenantModels().Commission.find({ policyId: policy._id, ...scope() }).sort({ createdAt: -1 }).lean();
  return present(rows as ICommission[]);
};

const DAY_MS = 86_400_000;
const buildFilter = (q: CommissionFilters): Record<string, unknown> => {
  const f: Record<string, unknown> = { ...scope() };
  if (q.status) f.status = q.status;
  if (q.agentId && !currentAgentId()) f.agentId = new Types.ObjectId(q.agentId);
  if (q.product) f.product = q.product;
  if (q.insuranceCompanyId) f.insuranceCompanyId = new Types.ObjectId(q.insuranceCompanyId);
  if (q.policyId) f.policyId = new Types.ObjectId(q.policyId);
  if (q.from || q.to) f.createdAt = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { $lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + DAY_MS) } : {}) };
  if (q.search) f.policyNumber = new RegExp(escapeRegex(q.search.trim()), 'i');
  return f;
};

/** Totals by status for a filter (paise). */
const totalsFor = async (filter: Record<string, unknown>) => {
  const rows = await tenantModels().Commission.aggregate<{ _id: CommissionStatus; count: number; commission: number; tds: number; payout: number }>([
    { $match: filter },
    { $group: { _id: '$status', count: { $sum: 1 }, commission: { $sum: '$commissionPaise' }, tds: { $sum: '$tdsPaise' }, payout: { $sum: '$payoutPaise' } } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id, { count: r.count, commissionPaise: r.commission, tdsPaise: r.tds, payoutPaise: r.payout }]));
};

export const list = async (q: ListCommissionsQuery) => {
  const { Commission } = tenantModels();
  const filter = buildFilter(q);
  const [rows, total, totals] = await Promise.all([
    (q.sortBy ? Commission.find(filter).sort({ [q.sortBy]: q.sortDir === 'desc' ? -1 : 1, _id: 1 }).collation({ locale: 'en', strength: 2, numericOrdering: true }) : Commission.find(filter).sort({ createdAt: -1 })).select('-history').skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Commission.countDocuments(filter),
    totalsFor(filter),
  ]);
  return { commissions: await present(rows as ICommission[]), total, totals, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
};

/** Agent-wise totals (count, commission, TDS, payout) by status; agents get only their own row. */
export const byAgent = async (q: CommissionFilters) => {
  const rows = await tenantModels().Commission.aggregate<{ _id: { agentId: Types.ObjectId | null; status: CommissionStatus }; count: number; commission: number; tds: number; payout: number }>([
    { $match: buildFilter(q) },
    { $group: { _id: { agentId: '$agentId', status: '$status' }, count: { $sum: 1 }, commission: { $sum: '$commissionPaise' }, tds: { $sum: '$tdsPaise' }, payout: { $sum: '$payoutPaise' } } },
  ]);
  const agents = await agentRefs(rows.map((r) => r._id.agentId));
  const out = new Map<string, { agent: { _id: Types.ObjectId; name: string; agentCode: string | null } | null; byStatus: Record<string, { count: number; commissionPaise: number; tdsPaise: number; payoutPaise: number }> }>();
  for (const r of rows) {
    const key = r._id.agentId?.toString() ?? 'none';
    const entry = out.get(key) ?? { agent: r._id.agentId ? (agents.get(key) ?? null) : null, byStatus: {} };
    entry.byStatus[r._id.status] = { count: r.count, commissionPaise: r.commission, tdsPaise: r.tds, payoutPaise: r.payout };
    out.set(key, entry);
  }
  return [...out.values()];
};

const rupees = (paise?: number | null) => (paise === null || paise === undefined ? '' : (paise / 100).toFixed(2));
const percent = (bp?: number | null) => (bp === null || bp === undefined ? '' : (bp / 100).toFixed(2));
const day = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');

export const exportRows = async (q: CommissionFilters) => {
  const found = await tenantModels().Commission.find(buildFilter(q)).select('-history').sort({ createdAt: -1 }).limit(10_001).lean();
  const truncated = found.length > 10_000;
  const rows = await present(found.slice(0, 10_000) as ICommission[]);
  const header = ['Policy number', 'Product', 'Insurance company', 'Agent', 'Agent code', 'Premium basis', 'Premium', 'Calculation', 'Rate %', 'Fixed amount', 'Commission', 'TDS %', 'TDS', 'Total payout', 'Status', 'Payment reference', 'Paid on', 'Created'];
  return {
    truncated,
    rows: [
      header,
      ...rows.map((r) => [r.policyNumber, r.product, r.insurer, r.agent?.name ?? '', r.agent?.agentCode ?? '', r.premiumBasis, rupees(r.premiumPaise), r.calculation, percent(r.rateBp), rupees(r.fixedPaise), rupees(r.commissionPaise), percent(r.tdsBp), rupees(r.tdsPaise), rupees(r.payoutPaise), r.status, r.paymentReference ?? '', day(r.paidAt), day(r.createdAt)]),
    ],
  };
};
