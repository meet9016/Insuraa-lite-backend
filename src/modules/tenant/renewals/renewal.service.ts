/**
 * Premium calendar and renewal work for the current tenant (rules: renewal.rules.ts).
 *
 * - Every list starts from the policies the member may see (policyScope), so agents get only their
 *   own (and their sub-agents') renewals, in the figures, the calendar and the export alike.
 * - A renewal appears on its policy's end date. A cycle somebody worked on (RenewalRecord) keeps
 *   appearing on its own date after the policy's dates were moved on.
 * - "Renewed premium" is the premium recorded when a renewal was marked Renewed; "received" is what
 *   receipts recorded as paid in the year (premiumReceipts).
 * - The events of the asked period are joined and filtered in memory (a financial year of one
 *   company); only the page asked for gets its follow-ups.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { indiaDay } from '../../../core/http/csv.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { listTypes } from '../../platform/masters/masters.match.js';
import { agentRefs } from '../agents/agent.directory.js';
import { ensureCodes } from '../codes/codes.js';
import { familyScope } from '../customers/customerAccess.js';
import * as FollowUpService from '../followups/followUp.service.js';
import { effectiveStatus, financialYear } from '../policies/policy.service.js';
import { findAccessiblePolicy, policyScope } from '../policies/policyAccess.js';
import { ensurePolicyTypeCodes } from '../policies/policyTypes.js';
import { IPolicy } from '../policies/policy.model.js';
import { IRenewalRecord } from './renewal.model.js';
import * as ReceiptService from '../premiumReceipts/premiumReceipt.service.js';
import { IPremiumReceipt } from '../premiumReceipts/premiumReceipt.model.js';
import { DAY, daysUntil, isMaturity, isOpen, premiumDues, shownStage, ShownStage, startOfToday } from './renewal.rules.js';
import { RenewalFilters, RenewalListQuery, SetStageInput } from './renewal.validation.js';

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const POLICY_FIELDS = 'policyNumber customerId type insuranceTypeCode insurer insuranceCompanyId planName premiumPaise sumInsuredPaise premiumFrequency premiumTermYears premiumEndDate payInInstalments startDate endDate status agentId familyGroupId';

type PolicyRow = Pick<IPolicy, '_id' | 'policyNumber' | 'customerId' | 'type' | 'insuranceTypeCode' | 'insurer' | 'planName' | 'premiumPaise' | 'sumInsuredPaise' | 'premiumFrequency' | 'premiumTermYears' | 'premiumEndDate' | 'payInInstalments' | 'startDate' | 'endDate' | 'status' | 'agentId' | 'familyGroupId'>;
interface RawEvent {
  kind: 'renewal' | 'maturity' | 'premium';
  date: Date;
  policy: PolicyRow;
  record: IRenewalRecord | null;
  /** Premium dates: the amount of this instalment. */
  amountPaise?: number;
}

/** Events in [from, to) of the policies in scope (optionally of one customer / one policy). */
const rawEvents = async (from: Date, to: Date, only: Record<string, unknown> = {}): Promise<RawEvent[]> => {
  const { Policy, RenewalRecord } = tenantModels();
  const scope = { $and: [policyScope(), only] };
  const range = { $gte: from, $lt: to };
  const [ending, life, records] = await Promise.all([
    Policy.find({ ...scope, status: { $in: ['Active', 'Expired'] }, endDate: range }).select(POLICY_FIELDS).lean(),
    Policy.find({ ...scope, $or: [{ type: 'Life' }, { payInInstalments: true }], status: 'Active', startDate: { $lt: to }, endDate: { $gt: from } }).select(POLICY_FIELDS).lean(),
    RenewalRecord.find({ cycleEnd: range }).lean(),
  ]);
  const recordOf = new Map(records.map((r) => [`${r.policyId}:${dayOf(r.cycleEnd)}`, r as IRenewalRecord]));
  const events: RawEvent[] = ending.map((p) => {
    const key = `${p._id}:${dayOf(p.endDate)}`;
    const record = recordOf.get(key) ?? null;
    recordOf.delete(key);
    return { kind: isMaturity(p) ? 'maturity' : 'renewal', date: p.endDate, policy: p, record };
  });
  // Worked-on cycles whose policy has moved on (dates corrected for the next year, or closed since).
  const rest = [...recordOf.values()];
  if (rest.length) {
    const policies = await Policy.find({ ...scope, _id: { $in: rest.map((r) => r.policyId) } }).select(POLICY_FIELDS).lean();
    const byId = new Map(policies.map((p) => [p._id.toString(), p]));
    for (const record of rest) {
      const policy = byId.get(record.policyId.toString());
      if (policy) events.push({ kind: 'renewal', date: record.cycleEnd, policy, record });
    }
  }
  for (const p of life) for (const d of premiumDues(p, from, to)) events.push({ kind: 'premium', date: d.date, policy: p, record: null, amountPaise: d.amountPaise });
  return events;
};

/** Customer, agent, group and shown stage of each event. */
const present = async (events: RawEvent[]) => {
  const { Customer, FamilyGroup } = tenantModels();
  const customerIds = [...new Set(events.map((e) => e.policy.customerId.toString()))].map((i) => new Types.ObjectId(i));
  const groupIds = events.map((e) => e.policy.familyGroupId).filter((g): g is Types.ObjectId => !!g);
  const duePolicies = new Map(events.filter((e) => e.kind === 'premium').map((e) => [e.policy._id.toString(), e.policy]));
  const receipts = duePolicies.size ? ((await tenantModels().PremiumReceipt.find({ policyId: { $in: [...duePolicies.values()].map((p) => p._id) } }).select('policyId dueDate amountPaise voidedAt').lean()) as IPremiumReceipt[]) : [];
  const dueStatus = new Map([...duePolicies].flatMap(([id, p]) => ReceiptService.ledger(p, receipts.filter((r) => r.policyId.toString() === id)).dues.map((d) => [`${id}:${dayOf(d.date)}`, d.status] as const)));
  const [customers, agents, groups, types] = await Promise.all([
    Customer.find({ _id: { $in: customerIds } }).select('name code phone email').lean(),
    agentRefs(events.map((e) => e.policy.agentId)),
    FamilyGroup.find({ ...familyScope(), $or: [{ _id: { $in: groupIds } }, { 'members.customerId': { $in: customerIds } }] }).select('name code members.customerId').lean(),
    listTypes(false),
  ]);
  const customerById = new Map(customers.map((c) => [c._id.toString(), c]));
  const groupById = new Map(groups.map((g) => [g._id.toString(), g]));
  const groupOfCustomer = new Map(groups.flatMap((g) => g.members.filter((m) => m.customerId).map((m) => [m.customerId!.toString(), g] as const)));
  const typeName = new Map(types.map((t) => [t.code, t.name]));
  const today = startOfToday();
  return events.map(({ kind, date, policy: p, record, amountPaise }) => {
    const c = customerById.get(p.customerId.toString());
    const g = (p.familyGroupId && groupById.get(p.familyGroupId.toString())) || groupOfCustomer.get(p.customerId.toString());
    const agent = p.agentId ? (agents.get(p.agentId.toString()) ?? null) : null;
    const typeCode = p.insuranceTypeCode ?? p.type;
    return {
      key: `${kind}:${p._id}:${dayOf(date)}`,
      kind,
      policyId: p._id.toString(),
      policyNumber: p.policyNumber,
      date,
      daysLeft: daysUntil(date, today),
      type: p.type,
      typeCode,
      typeName: typeName.get(typeCode) ?? p.type,
      insurer: p.insurer,
      planName: p.planName ?? null,
      premiumPaise: amountPaise ?? p.premiumPaise,
      payment: kind === 'premium' ? (dueStatus.get(`${p._id}:${dayOf(date)}`) ?? null) : null,
      /** Renewal: the recorded premium, else the current one. Maturity: nothing to collect. */
      estimatedPremiumPaise: kind === 'maturity' ? 0 : (record?.renewalPremiumPaise ?? amountPaise ?? p.premiumPaise),
      policyStatus: effectiveStatus(p),
      /** Premium dates and maturities have no renewal work. */
      stage: (kind === 'renewal' ? shownStage(record, date, today) : null) as ShownStage | null,
      workStage: record?.stage ?? null,
      remark: record?.remark ?? null,
      lostReason: record?.lostReason ?? null,
      renewedPolicyId: record?.renewedPolicyId?.toString() ?? null,
      customer: c ? { _id: c._id.toString(), name: c.name, code: c.code ?? null, phone: c.phone, email: c.email ?? null } : null,
      agent: agent ? { _id: agent._id.toString(), name: agent.name, agentCode: agent.agentCode, active: agent.active } : null,
      group: g ? { _id: g._id.toString(), name: g.name, code: g.code ?? null } : null,
    };
  });
};
export type RenewalRow = Awaited<ReturnType<typeof present>>[number];

const matches = (r: RenewalRow, f: RenewalFilters) => {
  if (f.kind !== 'all' && r.kind !== f.kind) return false;
  if (f.stage && !(f.stage === 'Open' ? r.stage !== null && isOpen(r.stage) : r.stage === f.stage)) return false;
  if (f.agentId && (f.agentId === 'none' ? r.agent !== null : r.agent?._id !== f.agentId)) return false;
  if (f.insuranceType && r.typeCode !== f.insuranceType) return false;
  if (f.insurer && r.insurer !== f.insurer) return false;
  if (f.groupCode && (f.groupCode === 'none' ? r.group !== null : r.group?.code?.toLowerCase() !== f.groupCode.toLowerCase())) return false;
  if (f.search) {
    const q = f.search.toLowerCase();
    // A code such as CUS-1005 is not a mobile: its digits must not match inside someone else's number.
    const digits = /[a-z]/.test(q) ? '' : q.replace(/\D/g, '');
    const text = [r.policyNumber, r.customer?.name, r.customer?.code, r.customer?.email, r.group?.code, r.group?.name, r.insurer, r.planName];
    if (!text.some((t) => t?.toLowerCase().includes(q)) && !(digits.length >= 4 && (r.customer?.phone ?? '').replace(/\D/g, '').includes(digits))) return false;
  }
  return true;
};

const prepare = async () => {
  await Promise.all([ensureCodes(), ensurePolicyTypeCodes()]);
};

const yearRange = (fy: string) => {
  const { $gte, $lt } = financialYear(fy);
  return { from: $gte, to: $lt };
};

/** What the filters already decide in the database, before anything is joined. */
const policyFilter = (f: RenewalFilters): Record<string, unknown> => ({
  ...(f.agentId ? { agentId: f.agentId === 'none' ? null : new Types.ObjectId(f.agentId) } : {}),
  ...(f.insurer ? { insurer: f.insurer } : {}),
  ...(f.insuranceType ? { insuranceTypeCode: f.insuranceType } : {}),
});

const load = async (f: RenewalFilters) => {
  await prepare();
  const { from, to } = yearRange(f.fy);
  return present(await rawEvents(from, to));
};

/** The stage filter, from the record and the date alone. */
const stageMatches = (e: RawEvent, q: RenewalFilters) => {
  if (!q.stage) return true;
  if (e.kind !== 'renewal') return false;
  const s = shownStage(e.record, e.date);
  return q.stage === 'Open' ? isOpen(s) : s === q.stage;
};

/** The events of a list: only the month or day asked for is read (within the year). */
const rawPeriod = async (q: RenewalFilters & { month?: string; day?: string }): Promise<RawEvent[]> => {
  await prepare();
  const year = yearRange(q.fy);
  const start = q.day ? new Date(q.day) : q.month ? new Date(`${q.month}-01`) : year.from;
  const end = q.day ? new Date(start.getTime() + DAY) : q.month ? new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)) : year.to;
  if (start < year.from || end > year.to) return [];
  const raw = await rawEvents(start, end, policyFilter(q));
  return raw.filter((e) => (q.kind === 'all' || e.kind === q.kind) && stageMatches(e, q));
};
const loadPeriod = async (q: RenewalFilters & { month?: string; day?: string }) => (await present(await rawPeriod(q))).filter((r) => matches(r, q));

/** Premium received in the year, on the policies the filters leave. */
const receivedIn = async (f: RenewalFilters) => {
  const { from, to } = yearRange(f.fy);
  const { PremiumReceipt, Policy } = tenantModels();
  const receipts = await PremiumReceipt.find({ voidedAt: null, paidOn: { $gte: from, $lt: to } }).select('policyId amountPaise').lean();
  if (!receipts.length) return 0;
  const policies = await Policy.find({ $and: [policyScope(), policyFilter(f), { _id: { $in: receipts.map((r) => r.policyId) } }] }).select(POLICY_FIELDS).lean();
  const rows = await present(policies.map((policy) => ({ kind: 'renewal' as const, date: policy.endDate, policy, record: null })));
  const kept = new Set(rows.filter((r) => matches(r, { ...f, stage: undefined, kind: 'all' })).map((r) => r.policyId));
  return receipts.reduce((n, r) => n + (kept.has(r.policyId.toString()) ? r.amountPaise : 0), 0);
};

const byStage = (rows: RenewalRow[]) => {
  const out: Partial<Record<ShownStage, number>> = {};
  for (const r of rows) if (r.stage) out[r.stage] = (out[r.stage] ?? 0) + 1;
  return out;
};
const sum = (rows: RenewalRow[], pick: (r: RenewalRow) => number) => rows.reduce((n, r) => n + pick(r), 0);

/** Figures, the twelve months and the filter choices of a financial year, for the current filters. */
export const overview = async (f: RenewalFilters) => {
  const all = await load(f);
  // The stage and event type only narrow the list: the figures always show every stage.
  const rows = all.filter((r) => matches(r, { ...f, stage: undefined, kind: 'all' }));
  const renewals = rows.filter((r) => r.kind === 'renewal');
  const premiums = rows.filter((r) => r.kind === 'premium');
  const today = startOfToday();
  const open = renewals.filter((r) => isOpen(r.stage!));
  const renewed = renewals.filter((r) => r.stage === 'Renewed');
  const { from } = yearRange(f.fy);
  const byMonth = new Map<string, RenewalRow[]>();
  for (const r of rows) {
    const key = dayOf(r.date).slice(0, 7);
    const list = byMonth.get(key);
    if (list) list.push(r);
    else byMonth.set(key, [r]);
  }
  const months = Array.from({ length: 12 }, (_, i) => {
    const month = dayOf(new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + i, 1))).slice(0, 7);
    const own = byMonth.get(month) ?? [];
    const inMonth = own.filter((r) => r.kind === 'renewal');
    const dues = own.filter((r) => r.kind === 'premium');
    return { month, renewals: inMonth.length, estimatedPremiumPaise: sum(inMonth, (r) => (r.stage === 'Lost' ? 0 : r.estimatedPremiumPaise)), stages: byStage(inMonth), premiumDues: dues.length, premiumDuePaise: sum(dues, (r) => r.premiumPaise), maturities: own.filter((r) => r.kind === 'maturity').length };
  });
  const uniq = <T>(values: (T | null | undefined)[], key: (v: T) => string) => [...new Map(values.filter((v): v is T => !!v).map((v) => [key(v), v])).values()];
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  return {
    fy: f.fy,
    summary: {
      total: renewals.length,
      upcoming: open.filter((r) => r.date >= today).length,
      dueSoon: open.filter((r) => r.date >= today && r.daysLeft <= 30).length,
      renewed: renewed.length,
      lost: renewals.filter((r) => r.stage === 'Lost').length,
      expired: renewals.filter((r) => r.stage === 'Expired').length,
      /** Everything not lost: what the year's renewals are worth. */
      estimatedPremiumPaise: sum(renewals, (r) => (r.stage === 'Lost' ? 0 : r.estimatedPremiumPaise)),
      openPremiumPaise: sum(open, (r) => r.estimatedPremiumPaise),
      receivedPremiumPaise: await receivedIn(f),
      renewedPremiumPaise: sum(renewed, (r) => r.estimatedPremiumPaise),
      premiumDues: premiums.length,
      premiumDuePaise: sum(premiums, (r) => r.premiumPaise),
      maturities: rows.filter((r) => r.kind === 'maturity').length,
      stages: byStage(renewals),
    },
    months,
    filters: {
      agents: uniq(all.map((r) => r.agent), (a) => a._id).map((a) => ({ _id: a._id, name: a.name })).sort(byName),
      insurers: [...new Set(all.map((r) => r.insurer))].sort(),
      types: uniq(all.map((r) => ({ code: r.typeCode, name: r.typeName })), (t) => t.code).sort(byName),
      groups: uniq(all.map((r) => r.group), (g) => g._id).map((g) => ({ code: g.code, name: g.name })).sort(byName),
    },
  };
};

const SORT: Record<NonNullable<RenewalListQuery['sortBy']>, (a: RenewalRow, b: RenewalRow) => number> = {
  date: (a, b) => a.date.getTime() - b.date.getTime(),
  customer: (a, b) => (a.customer?.name ?? '').localeCompare(b.customer?.name ?? ''),
  insurer: (a, b) => a.insurer.localeCompare(b.insurer),
  premium: (a, b) => a.premiumPaise - b.premiumPaise,
  estimated: (a, b) => a.estimatedPremiumPaise - b.estimatedPremiumPaise,
  stage: (a, b) => (a.stage ?? '').localeCompare(b.stage ?? ''),
};
const sorted = (rows: RenewalRow[], q: Pick<RenewalListQuery, 'sortBy' | 'sortDir'>) => {
  const dir = q.sortDir === 'desc' ? -1 : 1;
  return rows.sort((a, b) => dir * SORT[q.sortBy ?? 'date'](a, b) || a.date.getTime() - b.date.getTime() || a.policyNumber.localeCompare(b.policyNumber));
};

/** The next pending follow-up of each row's policy. */
const withFollowUps = async (rows: RenewalRow[]) => {
  const next = await tenantModels().FollowUp.find({ policyId: { $in: rows.map((r) => new Types.ObjectId(r.policyId)) }, status: 'Pending' }).select('policyId dueAt type').sort({ dueAt: 1 }).lean();
  return rows.map((r) => {
    const f = next.find((x) => x.policyId?.toString() === r.policyId);
    return { ...r, nextFollowUp: f ? { _id: f._id.toString(), dueAt: f.dueAt, type: f.type } : null };
  });
};

export const list = async (q: RenewalListQuery) => {
  // In date order with nothing that needs the customer or group: only the page shown is joined.
  if (!q.search && !q.groupCode && (!q.sortBy || q.sortBy === 'date')) {
    const raw = await rawPeriod(q);
    const dir = q.sortDir === 'desc' ? -1 : 1;
    raw.sort((a, b) => dir * (a.date.getTime() - b.date.getTime()) || a.policy.policyNumber.localeCompare(b.policy.policyNumber));
    const shown = await present(raw.slice((q.page - 1) * q.limit, q.page * q.limit));
    return { rows: await withFollowUps(shown), total: raw.length, page: q.page, limit: q.limit, totalPages: Math.max(1, Math.ceil(raw.length / q.limit)) };
  }
  const rows = sorted(await loadPeriod(q), q);
  const page = rows.slice((q.page - 1) * q.limit, q.page * q.limit);
  return { rows: await withFollowUps(page), total: rows.length, page: q.page, limit: q.limit, totalPages: Math.max(1, Math.ceil(rows.length / q.limit)) };
};

/** One month as calendar days: every event, soonest first. */
export const month = async (q: RenewalFilters & { month: string }) => {
  const rows = await loadPeriod(q);
  const days: Record<string, RenewalRow[]> = {};
  for (const r of sorted(rows, {} as RenewalListQuery)) (days[dayOf(r.date)] ??= []).push(r);
  return { month: q.month, days };
};

const EXPORT_LIMIT = 10_000;
const rupees = (p: number) => (p / 100).toFixed(2);
export const exportRows = async (q: RenewalListQuery) => {
  const rows = sorted(await loadPeriod(q), q);
  const header = ['Date', 'Event', 'Days left', 'Customer', 'Customer ID', 'Mobile', 'Group code', 'Group', 'Policy number', 'Insurer', 'Product', 'Insurance type', 'Current premium', 'Estimated premium', 'Agent', 'Renewal status', 'Remark'];
  const label = { renewal: 'Renewal', premium: 'Premium due', maturity: 'Maturity' };
  return {
    rows: [header, ...rows.slice(0, EXPORT_LIMIT).map((r) => [indiaDay(r.date), label[r.kind], r.daysLeft, r.customer?.name ?? '', r.customer?.code ?? '', r.customer?.phone ?? '', r.group?.code ?? '', r.group?.name ?? '', r.policyNumber, r.insurer, r.planName ?? '', r.typeName, rupees(r.premiumPaise), rupees(r.estimatedPremiumPaise), r.agent?.name ?? '', r.stage ?? '', r.remark ?? ''])],
    truncated: rows.length > EXPORT_LIMIT,
  };
};

/** Every renewal, past and coming, and the premium dates of the next year, of some customers' policies. */
export const forCustomers = async (customerIds: Types.ObjectId[]) => {
  await prepare();
  const today = startOfToday();
  const events = await rawEvents(new Date(0), new Date(8.64e15), { customerId: { $in: customerIds } });
  const inAYear = today.getTime() + 366 * DAY;
  const rows = await present(events.filter((e) => e.kind !== 'premium' || (e.date >= today && e.date.getTime() < inAYear)));
  return withFollowUps(sorted(rows, {} as RenewalListQuery));
};

/** Stage of the current cycle of these policies (for figures that only need "is it still open"). */
export const closedCycles = async (): Promise<Set<string>> => {
  const rows = await tenantModels().RenewalRecord.find({ stage: { $in: ['Renewed', 'Lost'] } }).select('policyId cycleEnd').lean();
  return new Set(rows.map((r) => `${r.policyId}:${dayOf(r.cycleEnd)}`));
};
export const cycleKey = (p: { _id: Types.ObjectId; endDate: Date }) => `${p._id}:${dayOf(p.endDate)}`;

/** The renewal side of one policy: its current cycle, every recorded cycle, and possible successors. */
export const ofPolicy = async (id: string) => {
  const policy = await findAccessiblePolicy(id, POLICY_FIELDS);
  await prepare();
  const { Policy, RenewalRecord } = tenantModels();
  const records = (await RenewalRecord.find({ policyId: policy._id }).sort({ cycleEnd: -1 }).lean()) as IRenewalRecord[];
  const current = records.find((r) => dayOf(r.cycleEnd) === dayOf(policy.endDate)) ?? null;
  const renewable = ['Active', 'Expired'].includes(policy.status) && !isMaturity(policy);
  const [row] = renewable ? await withFollowUps(await present([{ kind: 'renewal', date: policy.endDate, policy, record: current }])) : [null];
  const changes = await attachUsers(records.flatMap((r) => r.history.map((h) => ({ cycleEnd: r.cycleEnd, at: h.at, by: h.by as unknown, from: h.from ?? null, to: h.to, remark: h.remark ?? null }))), ['by']);
  // Another policy of the same customer and type that starts around this end date: only offered, never linked by itself.
  const [candidates, linked] = await Promise.all([
    Policy.find({ ...policyScope(), _id: { $ne: policy._id }, customerId: policy.customerId, type: policy.type, status: { $ne: 'Cancelled' }, startDate: { $gte: new Date(policy.endDate.getTime() - 60 * DAY), $lte: new Date(policy.endDate.getTime() + 180 * DAY) } })
      .select('policyNumber insurer startDate endDate premiumPaise').sort({ startDate: 1 }).limit(10).lean(),
    Policy.find({ ...policyScope(), _id: { $in: records.map((r) => r.renewedPolicyId).filter((x): x is Types.ObjectId => !!x) } }).select('policyNumber').lean(),
  ]);
  const number = new Map(linked.map((p) => [p._id.toString(), p.policyNumber]));
  const renewedAs = (r: IRenewalRecord | null) => (r?.renewedPolicyId && number.has(r.renewedPolicyId.toString()) ? { _id: r.renewedPolicyId.toString(), policyNumber: number.get(r.renewedPolicyId.toString())! } : null);
  const today = startOfToday();
  const dues = premiumDues(policy, today, new Date(today.getTime() + 366 * DAY));
  const premiumDates = await present(dues.map((d) => ({ kind: 'premium' as const, date: d.date, policy, record: null, amountPaise: d.amountPaise })));
  return {
    renewable,
    premiumDates,
    current: row ? { ...row, renewedAs: renewedAs(current) } : null,
    cycles: records.map((r) => ({ cycleEnd: r.cycleEnd, stage: shownStage(r, r.cycleEnd), renewalPremiumPaise: r.renewalPremiumPaise ?? null, lostReason: r.lostReason ?? null, remark: r.remark ?? null, renewedAs: renewedAs(r), updatedAt: r.updatedAt })),
    history: changes.sort((a, b) => b.at.getTime() - a.at.getTime()),
    candidates: candidates.map((c) => ({ _id: c._id.toString(), policyNumber: c.policyNumber, insurer: c.insurer, startDate: c.startDate, endDate: c.endDate, premiumPaise: c.premiumPaise })),
  };
};

/**
 * Sets the stage of one renewal cycle: the policy's current end date, or a cycle already recorded.
 * Nothing on the policy changes. A follow-up date also schedules a Renewal follow-up.
 */
export const setStage = async (id: string, input: SetStageInput, actorId: Types.ObjectId) => {
  const policy = await findAccessiblePolicy(id, POLICY_FIELDS);
  const { Policy, RenewalRecord, FollowUp } = tenantModels();
  const cycleEnd = new Date(input.cycleEnd);
  const isCurrent = dayOf(policy.endDate) === input.cycleEnd;
  let record = await RenewalRecord.findOne({ policyId: policy._id, cycleEnd });
  if (!record && !isCurrent) throw ApiError.conflict("This policy's dates were changed. Reload and try again.", 'RENEWAL_CYCLE_CHANGED');
  if (isCurrent && !['Active', 'Expired'].includes(policy.status)) throw ApiError.badRequest(`A ${policy.status.toLowerCase()} policy has no renewal.`, 'NOT_RENEWABLE');
  if (!record && isMaturity(policy)) throw ApiError.badRequest('A life policy matures on this date; there is nothing to renew.', 'NOT_RENEWABLE');
  let renewedPolicyId: Types.ObjectId | null = null;
  if (input.stage === 'Renewed' && input.renewedPolicyId) {
    const next = await Policy.findOne({ _id: { $eq: new Types.ObjectId(input.renewedPolicyId), $ne: policy._id }, customerId: policy.customerId, ...policyScope() }).select('_id').lean();
    if (!next) throw ApiError.badRequest('The renewed policy was not found for this customer.', 'POLICY_NOT_FOUND');
    renewedPolicyId = next._id;
  }
  // Scheduled first: a date in the past is refused before anything is saved.
  const followUp = input.followUpDate ? await FollowUpService.create({ policyId: id, date: input.followUpDate, time: input.followUpTime ?? '10:00', type: 'Renewal', ...(input.remark ? { notes: input.remark } : {}) }, actorId) : null;
  try {
    const from = record?.stage ?? null;
    record ??= new RenewalRecord({ policyId: policy._id, cycleEnd, history: [] });
    record.set({
      stage: input.stage,
      ...(input.renewalPremiumPaise !== undefined ? { renewalPremiumPaise: input.renewalPremiumPaise } : {}),
      ...(input.remark !== undefined ? { remark: input.remark || null } : {}),
      lostReason: input.stage === 'Lost' ? input.lostReason || null : null,
      renewedPolicyId,
      updatedBy: actorId,
    });
    record.history.push({ at: new Date(), by: actorId, from, to: input.stage, remark: (input.stage === 'Lost' && input.lostReason) || input.remark || null });
    await record.save();
  } catch (error) {
    if (followUp) await FollowUp.deleteOne({ _id: followUp._id });
    const e = error as { code?: number; name?: string };
    if (e.code === 11000 || e.name === 'VersionError') throw ApiError.conflict('Someone else just updated this renewal. Reload and try again.', 'RENEWAL_CHANGED');
    throw error;
  }
  return ofPolicy(id);
};
