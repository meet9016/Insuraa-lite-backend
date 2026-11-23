/**
 * Commission business logic for the current tenant.
 *
 * - One record per policy holds the insurer commission and, optionally, an agent's share of it
 *   (commission.ledger.ts). Its calculation inputs and results are a snapshot: later rule or policy
 *   changes never rewrite an approved record. Amounts are always calculated here.
 * - Approval (`status`: Pending -> Approved, send back, Cancelled) and settlement (received / paid,
 *   from payment allocations) are separate. Only Approved records can be settled, and a record with
 *   money allocated can't be sent back or cancelled until that money is reversed.
 * - "Mark paid" remains only for older records with no recorded agent share; everything else is
 *   settled through a recorded payment.
 * - Corrections after approval are adjustments: a signed amount, a reason, who and when. The
 *   original calculation stays. Every change is in the record's history and the audit log.
 * - Agents (read only) see only records where they have a stake, and only their own share: never
 *   the agency's commission, retained amount or receipts.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { indiaDay } from '../../../core/http/csv.js';
import { getContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { escapeRegex } from '../../../core/validation/common.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { IPolicy } from '../policies/policy.model.js';
import { assertObjectId, currentAgentId, findAccessiblePolicy } from '../policies/policyAccess.js';
import { agentRefs } from '../agents/agent.directory.js';
import { CommissionStatus, ICommission } from './commission.model.js';
import { calculate, distribute, percentToBp } from './commission.calc.js';
import { NOT_AGENCY_ONLY, agencyExpected, agencyExpectedExpr, agencyReceivedExpr, agencySettlementFilter, agentAmountExpr, agentPaidExpr, agentPayable, agentPayableExpr, agentSettlementFilter, distributionOf, ledgerOf } from './commission.ledger.js';
import { customerNames, exportAllocations, exportPayments, unallocatedTotals } from './commissionPayment.service.js';
import { AdjustCommissionInput, AgentShareInput, CommissionExportQuery, CommissionFilters, CommissionStatusInput, CreateCommissionInput, HoldInput, ListCommissionsQuery, UpdateCommissionInput } from './commission.validation.js';

export const STATUS_FLOW: Record<CommissionStatus, readonly CommissionStatus[]> = {
  Pending: ['Approved', 'Cancelled'],
  Approved: ['Paid', 'Cancelled', 'Pending'],
  Paid: [],
  Cancelled: [],
};

/** Agents only see their own records, and not those the agency keeps entirely. */
const scope = (): Record<string, unknown> => {
  const agentId = currentAgentId();
  return agentId ? { agentId, ...NOT_AGENCY_ONLY } : {};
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
const figures = (policy: IPolicy, v: { premiumBasis: ICommission['premiumBasis']; premiumPaise?: number; calculation: ICommission['calculation']; rateBp?: number | null; fixedPaise?: number | null; tdsBp: number }) => {
  const premiumPaise = v.premiumPaise ?? premiumFor(policy, v.premiumBasis);
  const rateBp = v.calculation === 'Percentage' ? (v.rateBp ?? 0) : null;
  const fixedPaise = v.calculation !== 'Percentage' ? (v.fixedPaise ?? 0) : null;
  const result = calculate({ premiumPaise, calculation: v.calculation, rateBp, fixedPaise, tdsBp: v.tdsBp });
  return { premiumBasis: v.premiumBasis, premiumPaise, calculation: v.calculation, rateBp, fixedPaise, tdsBp: v.tdsBp, ...result };
};

const NO_SHARE = { agentShareType: null, agentShareBp: null, agentFixedPaise: null, agentGrossPaise: 0, agentTdsBp: 0, agentTdsPaise: 0, agentNetPaise: 0 };

/**
 * The split of the insurer commission. No choice on a policy with an agent stays "unset" (nothing is
 * assumed); no agent means no agent commission, whatever was sent.
 */
const shareFields = (commissionPaise: number, agentId: Types.ObjectId | null | undefined, share: AgentShareInput | undefined, current?: Pick<ICommission, 'distribution' | 'agentShareType' | 'agentShareBp' | 'agentFixedPaise' | 'agentTdsBp'>) => {
  if (share && share.type !== 'None' && !agentId) throw ApiError.badRequest('This policy has no agent, so there is no agent commission.', 'NO_AGENT');
  if (!agentId) return { distribution: 'agency' as const, ...NO_SHARE };
  if (share?.type === 'None') return { distribution: 'agency' as const, ...NO_SHARE };
  const chosen = share
    ? { type: share.type, shareBp: share.type === 'Percentage' ? bpOf(share.percent, 'The agent’s share') ?? null : null, fixedPaise: share.type !== 'Percentage' ? (share.fixedPaise ?? null) : null, tdsBp: bpOf(share.tdsPercent, 'Agent TDS') ?? 0 }
    : current?.distribution === 'shared'
      ? { type: current.agentShareType!, shareBp: current.agentShareBp ?? null, fixedPaise: current.agentFixedPaise ?? null, tdsBp: current.agentTdsBp ?? 0 }
      : null;
  if (!chosen) return { distribution: current?.distribution === 'agency' ? ('agency' as const) : ('unset' as const), ...NO_SHARE };
  const split = distribute({ commissionPaise, type: chosen.type, shareBp: chosen.shareBp, fixedPaise: chosen.fixedPaise, tdsBp: chosen.tdsBp });
  if (split.agentGrossPaise <= 0) throw ApiError.badRequest('Enter the agent’s share, or choose no agent commission.', 'AGENT_SHARE_REQUIRED');
  if (split.agentGrossPaise > commissionPaise) throw ApiError.badRequest('The agent’s share can’t be more than the commission earned from the insurer.', 'SHARE_TOO_HIGH');
  return { distribution: 'shared' as const, agentShareType: chosen.type, agentShareBp: chosen.shareBp, agentFixedPaise: chosen.fixedPaise, agentGrossPaise: split.agentGrossPaise, agentTdsBp: chosen.tdsBp, agentTdsPaise: split.agentTdsPaise, agentNetPaise: split.agentNetPaise };
};

const snapshot = (policy: IPolicy) => ({ policyNumber: policy.policyNumber, agentId: policy.agentId ?? null, product: policy.type, insurer: policy.insurer, insuranceCompanyId: policy.insuranceCompanyId ?? null });

/** What an agent may see of a record: their own share, never the agency's figures. */
const forAgent = <T extends ICommission>(row: T) => {
  const l = ledgerOf(row);
  const { agencyAdjustmentPaise: _a, agencyReceivedPaise: _r, adjustments: _adj, ...rest } = row;
  const base = { ...rest, ledger: { distribution: l.distribution, needsShare: l.needsShare, agency: null, agent: l.agent, grossPaise: null, retainedPaise: null } };
  if (l.distribution !== 'shared') return base;
  return { ...base, commissionPaise: row.agentGrossPaise ?? 0, tdsBp: row.agentTdsBp ?? 0, tdsPaise: row.agentTdsPaise ?? 0, payoutPaise: l.agent!.payablePaise, calculation: 'Fixed' as const, rateBp: null, fixedPaise: null, notes: null };
};

const present = async (rows: ICommission[]) => {
  const [agents, customers] = await Promise.all([agentRefs(rows.map((r) => r.agentId)), customerNames(rows)]);
  const withUsers = await attachUsers(rows.map((r) => ({ ...r })), ['createdBy', 'approvedBy', 'paidBy', 'cancelledBy']);
  const isAgent = !!currentAgentId();
  return withUsers.map((r) => {
    const shaped = isAgent ? forAgent(r as ICommission) : { ...r, ledger: ledgerOf(r as ICommission) };
    return { ...shaped, agent: r.agentId ? (agents.get(r.agentId.toString()) ?? null) : null, customer: customers.get(r.policyId.toString()) ?? null };
  });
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

const assertOverrideReason = (calculation: string, notes?: string | null) => {
  if (calculation === 'Override' && !notes?.trim()) throw ApiError.badRequest('Add a note explaining the custom override.', 'OVERRIDE_REASON_REQUIRED');
};

export const create = async (input: CreateCommissionInput, actorId: Types.ObjectId) => {
  assertNotAgent();
  const policy = (await findAccessiblePolicy(input.policyId)) as IPolicy;
  if (policy.status === 'Cancelled') throw ApiError.badRequest('Cancelled policies cannot get a commission.', 'POLICY_CLOSED');
  assertOverrideReason(input.calculation, input.notes);
  const values = figures(policy, {
    premiumBasis: input.premiumBasis,
    premiumPaise: input.premiumPaise,
    calculation: input.calculation,
    rateBp: bpOf(input.ratePercent, 'The commission percentage'),
    fixedPaise: input.fixedPaise,
    tdsBp: bpOf(input.tdsPercent, 'TDS') ?? 0,
  });
  const split = shareFields(values.commissionPaise, policy.agentId, input.agentShare);
  try {
    const doc = await tenantModels().Commission.create({
      policyId: policy._id,
      ...snapshot(policy),
      ...values,
      ...split,
      notes: input.notes || null,
      status: 'Pending',
      isOpen: true,
      createdBy: actorId,
      updatedBy: actorId,
      history: [{ at: new Date(), by: actorId, action: 'created', from: null, to: 'Pending' }],
    });
    await audit(actorId, 'created', doc, { payoutPaise: doc.payoutPaise, distribution: doc.distribution, agentNetPaise: doc.agentNetPaise });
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
  assertOverrideReason(calculation, input.notes !== undefined ? input.notes : record.notes);
  // A new basis without an amount uses the policy's premium for that basis.
  const premiumPaise = input.premiumPaise ?? (input.premiumBasis && input.premiumBasis !== record.premiumBasis ? undefined : record.premiumPaise);
  if (calculation === 'Percentage' && input.ratePercent === undefined && record.rateBp == null) throw ApiError.badRequest('Enter the commission percentage.');
  if (calculation !== 'Percentage' && input.fixedPaise === undefined && record.fixedPaise == null) throw ApiError.badRequest('Enter the commission amount.');
  const before = { commissionPaise: record.commissionPaise, payoutPaise: record.payoutPaise, agentNetPaise: record.agentNetPaise ?? 0 };
  const values = figures(policy, {
    premiumBasis: basis,
    premiumPaise,
    calculation,
    rateBp: bpOf(input.ratePercent, 'The commission percentage') ?? record.rateBp,
    fixedPaise: input.fixedPaise ?? record.fixedPaise,
    tdsBp: bpOf(input.tdsPercent, 'TDS') ?? record.tdsBp,
  });
  record.set({
    ...snapshot(policy),
    ...values,
    ...shareFields(values.commissionPaise, policy.agentId, input.agentShare, { distribution: distributionOf(record), agentShareType: record.agentShareType, agentShareBp: record.agentShareBp, agentFixedPaise: record.agentFixedPaise, agentTdsBp: record.agentTdsBp ?? 0 }),
    ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
    updatedBy: actorId,
  });
  record.history.push({ at: new Date(), by: actorId, action: 'updated', from: String(before.payoutPaise), to: String(record.payoutPaise) });
  await record.save();
  await audit(actorId, 'updated', record, { before, after: { commissionPaise: record.commissionPaise, payoutPaise: record.payoutPaise, agentNetPaise: record.agentNetPaise } });
  return get(id);
};

export const changeStatus = async (id: string, input: CommissionStatusInput, actorId: Types.ObjectId) => {
  const record = await loadScoped(id);
  const from = record.status;
  const to = input.status;
  if (!STATUS_FLOW[from].includes(to)) throw ApiError.badRequest(`A ${from} commission cannot become ${to}.`, 'INVALID_TRANSITION');
  if ((to === 'Pending' || to === 'Cancelled') && ((record.agencyReceivedPaise ?? 0) > 0 || (record.agentPaidPaise ?? 0) > 0)) {
    throw ApiError.conflict('This commission has payments allocated. Reverse them first.', 'HAS_ALLOCATIONS');
  }
  if (to === 'Paid' && distributionOf(record) !== 'unset') throw ApiError.badRequest('Record a payment and allocate it to this policy instead.', 'USE_PAYMENTS');
  if (to === 'Paid' && (record.agencyReceivedPaise ?? 0) > 0) throw ApiError.badRequest('This commission is settled through payments.', 'USE_PAYMENTS');
  const now = new Date();
  if (to === 'Approved') record.set({ approvedAt: now, approvedBy: actorId });
  if (to === 'Pending') record.set({ approvedAt: null, approvedBy: null });
  if (to === 'Paid') {
    const paidAt = input.paidOn ? new Date(input.paidOn) : now;
    if (paidAt.getTime() > now.getTime()) throw ApiError.badRequest('The payment date cannot be in the future.');
    record.set({ paidAt, paidBy: actorId, paymentReference: input.paymentReference || null });
  }
  if (to === 'Cancelled') record.set({ cancelledAt: now, cancelledBy: actorId, cancelReason: input.reason || null, isOpen: false, onHold: false });
  record.status = to;
  record.updatedBy = actorId;
  record.history.push({ at: now, by: actorId, action: 'status', from, to });
  await record.save();
  await audit(actorId, `status.${to.toLowerCase()}`, record, { from, to });
  return get(id);
};

/** A correction after approval: never below what was already settled. A repeated request does nothing. */
export const adjust = async (id: string, input: AdjustCommissionInput, actorId: Types.ObjectId) => {
  const record = await loadScoped(id);
  if (record.status !== 'Approved') throw ApiError.badRequest('Only an approved commission can be adjusted. Edit a pending one directly.', 'COMMISSION_LOCKED');
  if ((record.adjustments ?? []).some((a) => a.key === input.idempotencyKey)) return get(id);
  const agencyDelta = input.agencyAdjustmentPaise ?? 0;
  const agentDelta = input.agentAdjustmentPaise ?? 0;
  if (!agencyDelta && !agentDelta) throw ApiError.badRequest('Enter an adjustment amount.');
  if (agentDelta && distributionOf(record) !== 'shared') throw ApiError.badRequest('This commission has no agent share to adjust.', 'NO_AGENT_SHARE');
  const next = { ...record.toObject(), agencyAdjustmentPaise: (record.agencyAdjustmentPaise ?? 0) + agencyDelta, agentAdjustmentPaise: (record.agentAdjustmentPaise ?? 0) + agentDelta } as ICommission;
  const rawAgency = record.payoutPaise + next.agencyAdjustmentPaise!;
  const rawAgent = (record.agentNetPaise ?? 0) + next.agentAdjustmentPaise!;
  if (rawAgency < 0 || rawAgent < 0) throw ApiError.badRequest('An adjustment can’t take a commission below zero.', 'ADJUSTMENT_TOO_LOW');
  if (agencyExpected(next) < (record.agencyReceivedPaise ?? 0)) throw ApiError.badRequest('The agency commission can’t go below what was already received. Reverse the payment first.', 'BELOW_SETTLED');
  if (agentPayable(next) < (record.agentPaidPaise ?? 0)) throw ApiError.badRequest('The agent commission can’t go below what was already paid. Reverse the payout first.', 'BELOW_SETTLED');
  if (distributionOf(record) === 'shared' && agentPayable(next) > record.commissionPaise + next.agencyAdjustmentPaise!) throw ApiError.badRequest('The agent’s commission can’t be more than the commission earned.', 'SHARE_TOO_HIGH');
  const now = new Date();
  const updated = await tenantModels().Commission.updateOne(
    { _id: record._id, status: 'Approved', 'adjustments.key': { $ne: input.idempotencyKey }, $expr: { $and: [{ $gte: [{ $add: [agencyExpectedExpr, agencyDelta] }, agencyReceivedExpr] }, { $gte: [{ $add: [agentPayableExpr, agentDelta] }, agentPaidExpr] }] } },
    {
      $inc: { agencyAdjustmentPaise: agencyDelta, agentAdjustmentPaise: agentDelta },
      $set: { updatedBy: actorId },
      $push: {
        adjustments: { key: input.idempotencyKey, at: now, by: actorId, agencyPaise: agencyDelta, agentPaise: agentDelta, reason: input.reason },
        history: { at: now, by: actorId, action: 'adjusted', from: String(agencyDelta), to: String(agentDelta) },
      },
    }
  );
  if (updated.modifiedCount !== 1) throw ApiError.conflict('This commission changed. Refresh and try again.', 'COMMISSION_CHANGED');
  await audit(actorId, 'adjusted', record, { agencyPaise: agencyDelta, agentPaise: agentDelta, reason: input.reason });
  return get(id);
};

/** On hold: no payment can be allocated to it until it is released. */
export const hold = async (id: string, input: HoldInput, actorId: Types.ObjectId) => {
  const record = await loadScoped(id);
  if (record.status === 'Cancelled' || record.status === 'Paid') throw ApiError.badRequest('This commission can’t be put on hold.', 'COMMISSION_LOCKED');
  if (!!record.onHold === input.onHold) return get(id);
  record.set({ onHold: input.onHold, holdReason: input.onHold ? input.reason ?? null : null, updatedBy: actorId });
  record.history.push({ at: new Date(), by: actorId, action: input.onHold ? 'on_hold' : 'released', from: null, to: input.reason ?? null });
  await record.save();
  await audit(actorId, input.onHold ? 'on_hold' : 'released', record, { reason: input.reason });
  return get(id);
};

/** Agents' history: what happened to their share, without the agency's amounts. */
const AGENT_HISTORY = new Set(['created', 'status', 'payout', 'payout_reversed', 'on_hold', 'released']);

export const get = async (id: string) => {
  assertObjectId(id, 'commission');
  const { Commission, CommissionAllocation, CommissionPayment } = tenantModels();
  const record = await Commission.findOne({ _id: new Types.ObjectId(id), ...scope() }).lean();
  if (!record) throw ApiError.notFound('Commission not found');
  const isAgent = !!currentAgentId();
  const [out] = await present([record as ICommission]);
  const visible = (record.history ?? []).filter((h) => !isAgent || AGENT_HISTORY.has(h.action));
  const history = await attachUsers(visible.map((h) => ({ ...h })).reverse(), ['by']);
  const rows = await CommissionAllocation.find({ commissionId: record._id, ...(isAgent ? { direction: 'outgoing' } : {}) }).sort({ createdAt: -1 }).lean();
  const payments = await CommissionPayment.find({ _id: { $in: rows.map((a) => a.paymentId) } }).select('reference paymentDate mode transactionRef insurerName').lean();
  const byPayment = new Map(payments.map((p) => [p._id.toString(), p]));
  const allocations = (await attachUsers(rows.map((a) => ({ ...a })), ['createdBy'])).map((a) => ({ ...a, payment: byPayment.get(a.paymentId.toString()) ?? null }));
  const adjustments = isAgent ? [] : await attachUsers((record.adjustments ?? []).map((a) => ({ ...a })).reverse(), ['by']);
  return { ...out, history, allocations, adjustments };
};

/** Every commission record of one policy (newest first), the open one included. */
export const forPolicy = async (policyId: string) => {
  const policy = await findAccessiblePolicy(policyId, '_id');
  const rows = await tenantModels().Commission.find({ policyId: policy._id, ...scope() }).sort({ createdAt: -1 }).lean();
  return present(rows as ICommission[]);
};

const DAY_MS = 86_400_000;
const buildFilter = async (q: CommissionFilters): Promise<Record<string, unknown>> => {
  const f: Record<string, unknown> = { ...scope() };
  if (q.status) f.status = q.status;
  if (q.agentId && !currentAgentId()) f.agentId = new Types.ObjectId(q.agentId);
  if (q.product) f.product = q.product;
  if (q.insuranceCompanyId) f.insuranceCompanyId = new Types.ObjectId(q.insuranceCompanyId);
  if (q.policyId) f.policyId = new Types.ObjectId(q.policyId);
  if (q.from || q.to) f.createdAt = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { $lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + DAY_MS) } : {}) };
  if (q.search) f.policyNumber = new RegExp(escapeRegex(q.search.trim()), 'i');
  if (q.customer?.trim()) {
    const { Customer, Policy } = tenantModels();
    const people = await Customer.find({ name: new RegExp(escapeRegex(q.customer.trim()), 'i') }).select('_id').limit(500).lean();
    const policies = await Policy.find({ customerId: { $in: people.map((c) => c._id) } }).select('_id').limit(5000).lean();
    const ids = policies.map((p) => p._id);
    f.policyId = q.policyId ? { $in: ids.filter((i) => i.equals(q.policyId!)) } : { $in: ids };
  }
  const settlement = q.settlement ? (currentAgentId() ? null : agencySettlementFilter(q.settlement)) : null;
  const agentSide = q.agentSettlement ? agentSettlementFilter(q.agentSettlement) : null;
  const parts = [settlement, agentSide].filter((p): p is Record<string, unknown> => !!p);
  if (parts.length) f.$and = parts;
  return f;
};

/** Totals by status for a filter (paise). Agents get their own amounts. */
const totalsFor = async (filter: Record<string, unknown>) => {
  const isAgent = !!currentAgentId();
  const rows = await tenantModels().Commission.aggregate<{ _id: CommissionStatus; count: number; commission: number; tds: number; payout: number }>([
    { $match: filter },
    { $group: { _id: '$status', count: { $sum: 1 }, commission: { $sum: isAgent ? { $cond: [{ $eq: ['$distribution', 'shared'] }, { $ifNull: ['$agentGrossPaise', 0] }, '$commissionPaise'] } : '$commissionPaise' }, tds: { $sum: isAgent ? { $cond: [{ $eq: ['$distribution', 'shared'] }, { $ifNull: ['$agentTdsPaise', 0] }, '$tdsPaise'] } : '$tdsPaise' }, payout: { $sum: isAgent ? agentAmountExpr : '$payoutPaise' } } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id, { count: r.count, commissionPaise: r.commission, tdsPaise: r.tds, payoutPaise: r.payout }]));
};

export const list = async (q: ListCommissionsQuery) => {
  const { Commission } = tenantModels();
  const filter = await buildFilter(q);
  const [rows, total, totals] = await Promise.all([
    (q.sortBy ? Commission.find(filter).sort({ [q.sortBy]: q.sortDir === 'desc' ? -1 : 1, _id: 1 }).collation({ locale: 'en', strength: 2, numericOrdering: true }) : Commission.find(filter).sort({ createdAt: -1 })).select('-history -adjustments').skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Commission.countDocuments(filter),
    totalsFor(filter),
  ]);
  return { commissions: await present(rows as ICommission[]), total, totals, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
};

/**
 * The page's summary for the current filters. Insurer -> agency and agency -> agent are reported
 * separately and never added together. Older records marked Paid without a transaction are counted
 * apart ("paid earlier"), as neither received nor outstanding.
 */
export const summary = async (q: CommissionFilters) => {
  const filter = await buildFilter(q);
  const isAgent = !!currentAgentId();
  const paidEarlier = { $and: [{ $eq: ['$status', 'Paid'] }, { $eq: [agencyReceivedExpr, 0] }] };
  const [row] = await tenantModels().Commission.aggregate<{ records: number; expected: number; received: number; payable: number; paid: number; earlierCount: number; earlierPaise: number; needsShare: number; withAgent: number }>([
    { $match: { ...filter, status: q.status === 'Cancelled' ? 'Cancelled' : (q.status ?? { $ne: 'Cancelled' }) } },
    {
      $group: {
        _id: null,
        records: { $sum: 1 },
        expected: { $sum: { $cond: [paidEarlier, 0, agencyExpectedExpr] } },
        received: { $sum: agencyReceivedExpr },
        payable: { $sum: isAgent ? { $cond: [{ $eq: ['$distribution', 'shared'] }, agentPayableExpr, { $cond: [{ $eq: ['$status', 'Paid'] }, 0, '$payoutPaise'] }] } : agentPayableExpr },
        paid: { $sum: isAgent ? { $add: [agentPaidExpr, { $cond: [{ $and: [{ $ne: ['$distribution', 'shared'] }, { $eq: ['$status', 'Paid'] }] }, '$payoutPaise', 0] }] } : agentPaidExpr },
        earlierCount: { $sum: { $cond: [paidEarlier, 1, 0] } },
        earlierPaise: { $sum: { $cond: [paidEarlier, '$payoutPaise', 0] } },
        needsShare: { $sum: { $cond: [{ $and: [{ $ne: ['$agentId', null] }, { $ne: ['$distribution', 'agency'] }, { $ne: ['$distribution', 'shared'] }] }, 1, 0] } },
        withAgent: { $sum: { $cond: [{ $eq: ['$distribution', 'shared'] }, 1, 0] } },
      },
    },
  ]);
  const unallocated = await unallocatedTotals({ insuranceCompanyId: q.insuranceCompanyId, agentId: q.agentId, from: q.from, to: q.to });
  const agent = isAgent ? { payablePaise: (row?.payable ?? 0) + (row?.paid ?? 0), paidPaise: row?.paid ?? 0, outstandingPaise: row?.payable ?? 0 } : { payablePaise: row?.payable ?? 0, paidPaise: row?.paid ?? 0, outstandingPaise: Math.max(0, (row?.payable ?? 0) - (row?.paid ?? 0)) };
  if (isAgent) {
    // Shared records' "payable" already includes what was paid.
    const shared = await tenantModels().Commission.aggregate<{ paid: number }>([{ $match: { ...filter, distribution: 'shared', status: { $ne: 'Cancelled' } } }, { $group: { _id: null, paid: { $sum: agentPaidExpr } } }]);
    const paidOnShared = shared[0]?.paid ?? 0;
    agent.payablePaise = (row?.payable ?? 0) + ((row?.paid ?? 0) - paidOnShared);
    agent.outstandingPaise = Math.max(0, agent.payablePaise - agent.paidPaise);
  }
  return {
    records: row?.records ?? 0,
    agency: isAgent ? null : { expectedPaise: row?.expected ?? 0, receivedPaise: row?.received ?? 0, outstandingPaise: Math.max(0, (row?.expected ?? 0) - (row?.received ?? 0)) },
    agent,
    unallocated,
    paidEarlier: isAgent ? null : { count: row?.earlierCount ?? 0, payoutPaise: row?.earlierPaise ?? 0 },
    needsShare: isAgent ? 0 : (row?.needsShare ?? 0),
    hasAgentCommission: (row?.withAgent ?? 0) > 0,
  };
};

/** Agent-wise figures. The agency's own commission is never part of them. */
export const byAgent = async (q: CommissionFilters) => {
  const filter = await buildFilter(q);
  const rows = await tenantModels().Commission.aggregate<{ _id: { agentId: Types.ObjectId | null; status: CommissionStatus }; count: number; commission: number; tds: number; payout: number; payable: number; paid: number; shared: number; unset: number }>([
    // Keeps an agent filter (always there for a signed-in agent): only records with no agent are left out.
    { $match: { ...filter, agentId: filter.agentId ?? { $ne: null } } },
    {
      $group: {
        _id: { agentId: '$agentId', status: '$status' },
        count: { $sum: 1 },
        commission: { $sum: { $cond: [{ $eq: ['$distribution', 'shared'] }, { $ifNull: ['$agentGrossPaise', 0] }, 0] } },
        tds: { $sum: { $cond: [{ $eq: ['$distribution', 'shared'] }, { $ifNull: ['$agentTdsPaise', 0] }, 0] } },
        payout: { $sum: { $cond: [{ $eq: ['$distribution', 'agency'] }, 0, agentAmountExpr] } },
        payable: { $sum: agentPayableExpr },
        paid: { $sum: agentPaidExpr },
        shared: { $sum: { $cond: [{ $eq: ['$distribution', 'shared'] }, 1, 0] } },
        unset: { $sum: { $cond: [{ $and: [{ $ne: ['$distribution', 'shared'] }, { $ne: ['$distribution', 'agency'] }] }, 1, 0] } },
      },
    },
  ]);
  const agents = await agentRefs(rows.map((r) => r._id.agentId));
  type Row = { agent: { _id: Types.ObjectId; name: string; agentCode: string | null } | null; policies: number; payablePaise: number; paidPaise: number; outstandingPaise: number; needsShare: number; paymentStatus: string; byStatus: Record<string, { count: number; commissionPaise: number; tdsPaise: number; payoutPaise: number }> };
  const out = new Map<string, Row>();
  for (const r of rows) {
    const key = r._id.agentId?.toString() ?? 'none';
    const entry = out.get(key) ?? { agent: r._id.agentId ? (agents.get(key) ?? null) : null, policies: 0, payablePaise: 0, paidPaise: 0, outstandingPaise: 0, needsShare: 0, paymentStatus: 'Payable', byStatus: {} };
    entry.byStatus[r._id.status] = { count: r.count, commissionPaise: r.commission, tdsPaise: r.tds, payoutPaise: r.payout };
    if (r._id.status !== 'Cancelled') {
      entry.policies += r.shared + r.unset;
      entry.payablePaise += r.payable;
      entry.paidPaise += r.paid;
      if (r._id.status !== 'Paid') entry.needsShare += r.unset;
    }
    out.set(key, entry);
  }
  return [...out.values()]
    .filter((e) => e.policies > 0 || Object.keys(e.byStatus).length > 0)
    .map((e) => {
      const outstandingPaise = Math.max(0, e.payablePaise - e.paidPaise);
      return { ...e, outstandingPaise, paymentStatus: !e.payablePaise ? 'No commission' : !e.paidPaise ? 'Payable' : outstandingPaise ? 'Partially Paid' : 'Paid' };
    });
};

const rupees = (paise?: number | null) => (paise === null || paise === undefined ? '' : (paise / 100).toFixed(2));
const percent = (bp?: number | null) => (bp === null || bp === undefined ? '' : (bp / 100).toFixed(2));
const day = indiaDay;

/** report: the records, or only those with an agency / agent balance, or the payments and allocations. */
export const exportRows = async (q: CommissionExportQuery) => {
  const report = q.report ?? 'policies';
  if (report === 'payments' || report === 'receipts' || report === 'payouts') return exportPayments({ ...paymentFiltersOf(q), direction: report === 'receipts' ? 'incoming' : report === 'payouts' ? 'outgoing' : q.direction });
  if (report === 'allocations') return exportAllocations({ ...paymentFiltersOf(q), direction: q.direction });
  if (report === 'by-agent') {
    const agents = await byAgent(q);
    return {
      truncated: false,
      rows: [
        ['Agent', 'Agent code', 'Policies', 'Agent commission', 'Paid', 'Outstanding', 'Payment status', 'Records without a share'],
        ...agents.map((r) => [r.agent?.name ?? 'Unknown agent', r.agent?.agentCode ?? '', r.policies, rupees(r.payablePaise), rupees(r.paidPaise), rupees(r.outstandingPaise), r.paymentStatus, r.needsShare]),
      ],
    };
  }
  const isAgent = !!currentAgentId();
  const filter = await buildFilter(q);
  if (report === 'agency-outstanding') {
    if (isAgent) throw ApiError.forbidden('This report is for the agency.', 'PERMISSION_REQUIRED');
    Object.assign(filter, { status: { $nin: ['Cancelled', 'Paid'] }, $expr: { $lt: [agencyReceivedExpr, agencyExpectedExpr] } });
  }
  if (report === 'agency-received') {
    if (isAgent) throw ApiError.forbidden('This report is for the agency.', 'PERMISSION_REQUIRED');
    Object.assign(filter, { $expr: { $gt: [agencyReceivedExpr, 0] } });
  }
  if (report === 'agent-payable') Object.assign(filter, { distribution: 'shared', status: { $ne: 'Cancelled' } });
  if (report === 'agent-paid') Object.assign(filter, { distribution: 'shared', $expr: { $gt: [agentPaidExpr, 0] } });
  if (report === 'agent-outstanding') Object.assign(filter, { distribution: 'shared', status: { $ne: 'Cancelled' }, $expr: { $lt: [agentPaidExpr, agentPayableExpr] } });
  const { Commission } = tenantModels();
  const ordered = q.sortBy ? Commission.find(filter).sort({ [q.sortBy]: q.sortDir === 'desc' ? -1 : 1, _id: 1 }).collation({ locale: 'en', strength: 2, numericOrdering: true }) : Commission.find(filter).sort({ createdAt: -1 });
  const found = await ordered.select('-history -adjustments').limit(10_001).lean();
  const truncated = found.length > 10_000;
  const rows = await present(found.slice(0, 10_000) as ICommission[]);
  if (isAgent) {
    return {
      truncated,
      rows: [
        ['Policy number', 'Customer', 'Product', 'Insurance company', 'Your commission', 'TDS', 'Payable to you', 'Paid to you', 'Outstanding', 'Payment status', 'Approval', 'Created'],
        ...rows.map((r) => {
          const a = r.ledger.agent;
          return [r.policyNumber, r.customer ?? '', r.product, r.insurer, rupees(r.commissionPaise), rupees(r.tdsPaise), rupees(a?.payablePaise ?? r.payoutPaise), rupees(a?.paidPaise ?? (r.status === 'Paid' ? r.payoutPaise : 0)), rupees(a?.outstandingPaise ?? (r.status === 'Paid' ? 0 : r.payoutPaise)), a?.status ?? (r.status === 'Paid' ? 'Paid earlier' : 'Share not set'), r.status, day(r.createdAt)];
        }),
      ],
    };
  }
  const header = ['Policy number', 'Customer', 'Product', 'Insurance company', 'Agent', 'Agent code', 'Premium basis', 'Premium', 'Calculation', 'Rate %', 'Fixed amount', 'Commission from insurer', 'TDS %', 'TDS', 'Agency expected (after TDS)', 'Agency received', 'Agency outstanding', 'Agency settlement', 'Agency retained share', 'Agent share', 'Agent TDS', 'Agent payable', 'Agent paid', 'Agent outstanding', 'Agent payment status', 'Approval', 'Payment reference', 'Paid on', 'Created'];
  return {
    truncated,
    rows: [
      header,
      ...rows.map((r) => {
        const l = ledgerOf(r as unknown as ICommission);
        return [r.policyNumber, r.customer ?? '', r.product, r.insurer, r.agent?.name ?? '', r.agent?.agentCode ?? '', r.premiumBasis, rupees(r.premiumPaise), r.calculation, percent(r.rateBp), rupees(r.fixedPaise), rupees(r.commissionPaise), percent(r.tdsBp), rupees(r.tdsPaise), rupees(l.agency.expectedPaise), rupees(l.agency.receivedPaise), rupees(l.agency.outstandingPaise), l.agency.status, rupees(l.retainedPaise), l.agent ? rupees(r.agentGrossPaise ?? 0) : '', l.agent ? rupees(r.agentTdsPaise ?? 0) : '', l.agent ? rupees(l.agent.payablePaise) : '', l.agent ? rupees(l.agent.paidPaise) : '', l.agent ? rupees(l.agent.outstandingPaise) : '', l.agent?.status ?? (l.needsShare ? 'Share not set' : ''), r.status, r.paymentReference ?? '', day(r.paidAt), day(r.createdAt)];
      }),
    ],
  };
};

const paymentFiltersOf = (q: CommissionExportQuery) => ({ insuranceCompanyId: q.insuranceCompanyId, agentId: currentAgentId() ? undefined : q.agentId, from: q.from, to: q.to, search: q.paymentSearch, paymentStatus: q.paymentStatus });
