/**
 * Reports hub (Business Intelligence & Reports): six registers built from the company's own
 * records, each viewable (KPIs + a paged, searchable table) and downloadable as CSV for Excel.
 *
 *   policy-register      every policy: insurer, sum insured, premium breakdown, renewal date
 *   expected-commission  per policy: recorded or estimated commission, status, monthly forecast,
 *                        upcoming (renewals due) and overdue receivables, totals per agent
 *   client-portfolio     customers ranked by annual premium, products held, cross-sell gaps,
 *                        multi-policy families
 *   renewals             policies ending from 30 days ago to 90 days ahead, with the renewal
 *                        follow-ups recorded against them (the touchpoints)
 *   team-performance     agents and sub-agents (policies, premium, policy credits allocated /
 *                        used, commission) and staff logins (last sign-in, policies added)
 *   ai-ledger            every policy-credit debit and refund (the AI reading ledger) and every
 *                        credit grant (plan purchases), with a running balance
 *
 * Scope: agents see their own business only (policyScope / commission scope), and never the team or
 * the AI ledger. Rows are built once per request from lean queries; a report holds at most
 * MAX_ROWS rows (the CSV says when it was cut). Money is shown in rupees.
 * Not recorded anywhere, so not reported: AI token counts, and renewal reminder deliveries (none are
 * sent automatically; the renewal report shows the follow-ups people logged instead).
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext, getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { Permission } from '../../platform/memberships/permissions.js';
import { Membership } from '../../platform/memberships/membership.model.js';
import { User } from '../../platform/users/user.model.js';
import { Tenant } from '../../platform/tenants/tenant.model.js';
import { Subscription } from '../../platform/billing/subscription.model.js';
import { AiCreditLedger } from '../../platform/extractions/aiCreditLedger.model.js';
import { indiaDay } from '../../../core/http/csv.js';
import { NOT_AGENCY_ONLY, agentAmountExpr, agentPaidExpr, ledgerOf } from '../commissions/commission.ledger.js';
import * as PolicyCredits from '../../platform/extractions/policyCredits.service.js';
import { currentAgentId, policyScope } from '../policies/policyAccess.js';
import { effectiveStatus } from '../policies/policy.service.js';
import { effectiveStatus as followUpStatus } from '../followups/followUp.service.js';
import { agentRefs, loadAgents } from '../agents/agent.directory.js';

export const MAX_ROWS = 10_000;
const DAY = 86_400_000;

export type ColumnKind = 'text' | 'money' | 'number' | 'date' | 'percent';
export interface Column { key: string; label: string; kind: ColumnKind }
export interface Kpi { label: string; value: number | string; kind: ColumnKind | 'text'; note?: string }
type Row = Record<string, string | number | null>;
export interface ReportData { rows: Row[]; kpis: Kpi[]; charts?: { title: string; kind: ColumnKind; points: { label: string; value: number }[] }[]; notes?: string[] }

interface ReportDef {
  key: string;
  title: string;
  description: string;
  permission: Permission;
  /** Agents may open it (scoped to their own business). */
  forAgents: boolean;
  columns: Column[];
  /** The number shown on the hub card. */
  count: () => Promise<number>;
  build: () => Promise<ReportData>;
}

const rupees = (paise?: number | null) => (paise === null || paise === undefined ? null : Math.round(paise) / 100);
const day = (d?: Date | string | null) => (d ? indiaDay(d) : null);
const month = (d: Date) => d.toISOString().slice(0, 7);
const FREQ: Record<string, number> = { Monthly: 12, Quarterly: 4, HalfYearly: 2, Yearly: 1, Single: 1 };
/** Premium for one year of cover (a monthly premium x 12; a single premium counts once). */
const annual = (p: { premiumPaise: number; premiumFrequency?: string | null }) => p.premiumPaise * (FREQ[p.premiumFrequency ?? 'Yearly'] ?? 1);
const sum = (rows: Row[], key: string) => Math.round(rows.reduce((n, r) => n + (Number(r[key]) || 0), 0) * 100) / 100;
const CORE_PRODUCTS = ['Health', 'Life', 'Motor'] as const;

/** Names of customers, families and agents for a set of policies (one query each). */
const lookups = async (policies: { customerId: Types.ObjectId; familyGroupId?: Types.ObjectId | null; agentId?: Types.ObjectId | null }[]) => {
  const { Customer, FamilyGroup } = tenantModels();
  const [customers, families, agents] = await Promise.all([
    Customer.find({ _id: { $in: [...new Set(policies.map((p) => p.customerId.toString()))].map((id) => new Types.ObjectId(id)) } }).select('name phone pan').lean(),
    FamilyGroup.find({ _id: { $in: policies.map((p) => p.familyGroupId).filter((g): g is Types.ObjectId => !!g) } }).select('name').lean(),
    agentRefs(policies.map((p) => p.agentId)),
  ]);
  const customer = new Map(customers.map((c) => [c._id.toString(), c]));
  const family = new Map(families.map((f) => [f._id.toString(), f.name]));
  return {
    customer: (id: Types.ObjectId) => customer.get(id.toString()),
    family: (id?: Types.ObjectId | null) => (id ? (family.get(id.toString()) ?? null) : null),
    agent: (id?: Types.ObjectId | null) => (id ? (agents.get(id.toString())?.name ?? null) : null),
  };
};

const POLICY_FIELDS = 'policyNumber type insurer planName status startDate endDate sumInsuredPaise premiumPaise netPremiumPaise gstPaise premiumFrequency customerId agentId familyGroupId commissionPercent createdAt createdBy';
const loadPolicies = () => tenantModels().Policy.find(policyScope()).select(POLICY_FIELDS).sort({ createdAt: -1 }).limit(MAX_ROWS).lean();

/* ---------------- 1. Master Policy Register ---------------- */

const policyRegister: ReportDef = {
  key: 'policy-register',
  title: 'Master Policy Register',
  description: 'Every active and historical policy with insurer, sum insured, premium breakdown and renewal date.',
  permission: 'policies.read',
  forAgents: true,
  columns: [
    { key: 'policyNumber', label: 'Policy no.', kind: 'text' },
    { key: 'customer', label: 'Policyholder', kind: 'text' },
    { key: 'mobile', label: 'Mobile', kind: 'text' },
    { key: 'type', label: 'Type', kind: 'text' },
    { key: 'insurer', label: 'Insurer', kind: 'text' },
    { key: 'plan', label: 'Plan', kind: 'text' },
    { key: 'status', label: 'Status', kind: 'text' },
    { key: 'startDate', label: 'Start', kind: 'date' },
    { key: 'renewalDate', label: 'Renewal / end', kind: 'date' },
    { key: 'sumInsured', label: 'Sum insured', kind: 'money' },
    { key: 'netPremium', label: 'Net premium', kind: 'money' },
    { key: 'gst', label: 'GST', kind: 'money' },
    { key: 'totalPremium', label: 'Total premium', kind: 'money' },
    { key: 'frequency', label: 'Payment mode', kind: 'text' },
    { key: 'agent', label: 'Agent', kind: 'text' },
    { key: 'family', label: 'Family', kind: 'text' },
    { key: 'addedOn', label: 'Added on', kind: 'date' },
  ],
  count: () => tenantModels().Policy.countDocuments(policyScope()),
  build: async () => {
    const policies = await loadPolicies();
    const l = await lookups(policies);
    const rows: Row[] = policies.map((p) => {
      const c = l.customer(p.customerId);
      return {
        policyNumber: p.policyNumber,
        customer: c?.name ?? null,
        mobile: c?.phone ?? null,
        type: p.type,
        insurer: p.insurer,
        plan: p.planName ?? null,
        status: effectiveStatus(p),
        startDate: day(p.startDate),
        renewalDate: day(p.endDate),
        sumInsured: rupees(p.sumInsuredPaise),
        netPremium: rupees(p.netPremiumPaise),
        gst: rupees(p.gstPaise),
        totalPremium: rupees(p.premiumPaise),
        frequency: p.premiumFrequency ?? null,
        agent: l.agent(p.agentId),
        family: l.family(p.familyGroupId),
        addedOn: day(p.createdAt),
      };
    });
    const active = rows.filter((r) => r.status === 'Active');
    const byInsurer = new Map<string, number>();
    for (const r of active) byInsurer.set(String(r.insurer || 'Unknown'), (byInsurer.get(String(r.insurer || 'Unknown')) ?? 0) + (Number(r.totalPremium) || 0));
    return {
      rows,
      kpis: [
        { label: 'Policies', value: rows.length, kind: 'number' },
        { label: 'Active', value: active.length, kind: 'number', note: `${rows.length - active.length} draft, expired or closed` },
        { label: 'Premium in force', value: sum(active, 'totalPremium'), kind: 'money' },
        { label: 'Sum insured in force', value: sum(active, 'sumInsured'), kind: 'money' },
      ],
      charts: [{ title: 'Premium in force by insurer', kind: 'money', points: [...byInsurer].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([label, value]) => ({ label, value: Math.round(value) })) }],
    };
  },
};

/* ---------------- 2. Expected Commission ---------------- */

const expectedCommission: ReportDef = {
  key: 'expected-commission',
  title: 'Expected Commission Report',
  description: 'Policy-wise expected commission, monthly forecast, upcoming and overdue receivables, and totals per agent.',
  permission: 'commissions.read',
  forAgents: true,
  columns: [
    { key: 'policyNumber', label: 'Policy no.', kind: 'text' },
    { key: 'customer', label: 'Policyholder', kind: 'text' },
    { key: 'insurer', label: 'Insurer', kind: 'text' },
    { key: 'agent', label: 'Agent', kind: 'text' },
    { key: 'premium', label: 'Premium basis', kind: 'money' },
    { key: 'rate', label: 'Rate %', kind: 'percent' },
    { key: 'expected', label: 'Expected commission', kind: 'money' },
    { key: 'tds', label: 'TDS', kind: 'money' },
    { key: 'payout', label: 'Net payout', kind: 'money' },
    { key: 'status', label: 'Status', kind: 'text' },
    { key: 'source', label: 'Source', kind: 'text' },
    { key: 'expectedMonth', label: 'Expected in', kind: 'text' },
    { key: 'receivable', label: 'Receivable', kind: 'text' },
    { key: 'paidOn', label: 'Paid on', kind: 'date' },
  ],
  count: async () => tenantModels().Policy.countDocuments({ ...policyScope(), $or: [{ commissionPercent: { $gt: 0 } }, { _id: { $in: await tenantModels().Commission.distinct('policyId', { isOpen: true, ...(currentAgentId() ? { agentId: currentAgentId() } : {}) }) } }] }),
  build: async () => {
    const { Commission } = tenantModels();
    const agentId = currentAgentId();
    const [policies, records] = await Promise.all([loadPolicies(), Commission.find({ isOpen: true, ...(agentId ? { agentId } : {}) }).lean()]);
    const byPolicy = new Map(records.map((r) => [r.policyId.toString(), r]));
    const l = await lookups(policies);
    const now = Date.now();
    const rows: Row[] = [];
    let receivedPaise = 0;
    for (const p of policies) {
      const rec = byPolicy.get(p._id.toString());
      // An agent sees only their own share: nothing for a commission the agency keeps entirely.
      if (agentId && rec?.distribution === 'agency') continue;
      const ledger = rec ? ledgerOf(rec) : null;
      const agentShare = agentId && ledger?.agent ? rec! : null;
      const rate = agentShare ? null : rec?.rateBp != null ? rec.rateBp / 100 : (p.commissionPercent ?? null);
      if (!rec && !rate) continue;
      const basis = rec?.premiumPaise ?? p.netPremiumPaise ?? p.premiumPaise;
      const expectedPaise = agentShare ? (agentShare.agentGrossPaise ?? 0) : rec?.commissionPaise ?? Math.round((basis * (rate ?? 0)) / 100);
      const due = new Date(p.startDate);
      const age = (now - due.getTime()) / DAY;
      const status = rec?.status ?? 'Estimated';
      const settled = status === 'Paid' || (agentShare ? ledger?.agent?.status === 'Paid' : ledger?.agency.status === 'Settled');
      receivedPaise += settled ? expectedPaise : agentShare ? (ledger?.agent?.paidPaise ?? 0) : (ledger?.agency.receivedPaise ?? 0);
      const receivable = settled ? 'Received' : age > 45 ? 'Overdue' : due.getTime() > now ? 'Upcoming' : 'Due';
      rows.push({
        policyNumber: p.policyNumber,
        customer: l.customer(p.customerId)?.name ?? null,
        insurer: p.insurer,
        agent: l.agent(rec?.agentId ?? p.agentId),
        premium: rupees(basis),
        rate,
        expected: rupees(expectedPaise),
        tds: rupees(agentShare ? (agentShare.agentTdsPaise ?? 0) : (rec?.tdsPaise ?? null)),
        payout: rupees(agentShare ? ledger!.agent!.payablePaise : (rec?.payoutPaise ?? null)),
        status,
        source: rec ? 'Commission record' : 'Estimated from policy rate',
        expectedMonth: month(due),
        receivable,
        paidOn: day(rec?.paidAt ?? null),
      });
    }
    // Upcoming: renewals in the next 90 days at the same rate (a forecast, not a record).
    const upcoming = policies.filter((p) => p.endDate && p.endDate.getTime() >= now && p.endDate.getTime() <= now + 90 * DAY && effectiveStatus(p) === 'Active');
    let renewalForecast = 0;
    for (const p of upcoming) {
      const rate = byPolicy.get(p._id.toString())?.rateBp != null ? byPolicy.get(p._id.toString())!.rateBp! / 100 : (p.commissionPercent ?? 0);
      renewalForecast += ((p.netPremiumPaise ?? p.premiumPaise) * rate) / 100;
    }
    const months = new Map<string, number>();
    for (let i = -5; i <= 6; i++) {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + i);
      months.set(month(d), 0);
    }
    for (const r of rows) if (months.has(String(r.expectedMonth))) months.set(String(r.expectedMonth), (months.get(String(r.expectedMonth)) ?? 0) + (Number(r.expected) || 0));
    const byAgent = new Map<string, number>();
    for (const r of rows) byAgent.set(String(r.agent ?? 'No agent'), (byAgent.get(String(r.agent ?? 'No agent')) ?? 0) + (Number(r.expected) || 0));
    const open = rows.filter((r) => r.receivable !== 'Received');
    return {
      rows,
      kpis: [
        { label: 'Expected commission', value: sum(rows, 'expected'), kind: 'money', note: `${rows.length} policies` },
        { label: 'Received', value: receivedPaise / 100, kind: 'money' },
        { label: 'Overdue receivable', value: sum(open.filter((r) => r.receivable === 'Overdue'), 'expected'), kind: 'money', note: 'Not paid 45+ days after the policy started' },
        { label: 'Renewals forecast (90 days)', value: Math.round(renewalForecast) / 100, kind: 'money', note: `${upcoming.length} renewals at their current rate` },
      ],
      charts: [
        { title: 'Monthly expected commission', kind: 'money', points: [...months].map(([label, value]) => ({ label, value: Math.round(value) })) },
        { title: 'Expected commission by agent', kind: 'money', points: [...byAgent].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([label, value]) => ({ label, value: Math.round(value) })) },
      ],
      notes: ['Policies without a commission record are estimated from the commission % on the policy (net premium, or total premium when no net is recorded).'],
    };
  },
};

/* ---------------- 3. Client Portfolio & Volume ---------------- */

const clientPortfolio: ReportDef = {
  key: 'client-portfolio',
  title: 'Client Portfolio & Volume Report',
  description: 'Clients ranked by annual premium volume, products held, cross-sell opportunities and multi-policy families.',
  permission: 'customers.read',
  forAgents: true,
  columns: [
    { key: 'rank', label: 'Rank', kind: 'number' },
    { key: 'customer', label: 'Client', kind: 'text' },
    { key: 'mobile', label: 'Mobile', kind: 'text' },
    { key: 'family', label: 'Family', kind: 'text' },
    { key: 'policies', label: 'Policies', kind: 'number' },
    { key: 'active', label: 'Active', kind: 'number' },
    { key: 'products', label: 'Products held', kind: 'text' },
    { key: 'annualPremium', label: 'Annual premium', kind: 'money' },
    { key: 'sumInsured', label: 'Sum insured (active)', kind: 'money' },
    { key: 'crossSell', label: 'Cross-sell opportunity', kind: 'text' },
    { key: 'nextRenewal', label: 'Next renewal', kind: 'date' },
  ],
  count: async () => (await tenantModels().Policy.distinct('customerId', policyScope())).length,
  build: async () => {
    const policies = await loadPolicies();
    const l = await lookups(policies);
    const now = Date.now();
    const by = new Map<string, typeof policies>();
    for (const p of policies) by.set(p.customerId.toString(), [...(by.get(p.customerId.toString()) ?? []), p]);
    const rows: Row[] = [...by.values()].map((list) => {
      const active = list.filter((p) => effectiveStatus(p) === 'Active');
      const products = [...new Set(list.map((p) => p.type))];
      const gaps = CORE_PRODUCTS.filter((t) => !products.includes(t));
      const next = active.map((p) => p.endDate).filter((d) => d && d.getTime() >= now).sort((a, b) => a.getTime() - b.getTime())[0];
      const families = [...new Set(list.map((p) => l.family(p.familyGroupId)).filter(Boolean))];
      return {
        rank: 0,
        customer: l.customer(list[0].customerId)?.name ?? null,
        mobile: l.customer(list[0].customerId)?.phone ?? null,
        family: families.join(', ') || null,
        policies: list.length,
        active: active.length,
        products: products.join(', '),
        annualPremium: rupees(active.reduce((n, p) => n + annual(p), 0)),
        sumInsured: rupees(active.reduce((n, p) => n + (p.sumInsuredPaise ?? 0), 0)),
        crossSell: gaps.length ? `No ${gaps.join(' / ')} cover` : 'Holds Health, Life and Motor',
        nextRenewal: day(next ?? null),
      };
    });
    rows.sort((a, b) => (Number(b.annualPremium) || 0) - (Number(a.annualPremium) || 0));
    rows.forEach((r, i) => (r.rank = i + 1));
    // Families holding more than one policy.
    const famPolicies = new Map<string, number>();
    for (const p of policies) if (p.familyGroupId) famPolicies.set(p.familyGroupId.toString(), (famPolicies.get(p.familyGroupId.toString()) ?? 0) + 1);
    const total = sum(rows, 'annualPremium');
    const top10 = sum(rows.slice(0, 10), 'annualPremium');
    return {
      rows,
      kpis: [
        { label: 'Clients', value: rows.length, kind: 'number' },
        { label: 'Multi-policy clients', value: rows.filter((r) => Number(r.policies) > 1).length, kind: 'number' },
        { label: 'Multi-policy families', value: [...famPolicies.values()].filter((n) => n > 1).length, kind: 'number' },
        { label: 'Annual premium volume', value: total, kind: 'money', note: total ? `Top 10 clients: ${Math.round((top10 / total) * 100)}%` : undefined },
      ],
      charts: [{ title: 'Top clients by annual premium', kind: 'money', points: rows.slice(0, 8).map((r) => ({ label: String(r.customer ?? '—'), value: Math.round(Number(r.annualPremium) || 0) })) }],
      notes: ['Annual premium = active policies’ premium for one year (monthly x 12, quarterly x 4, half-yearly x 2). Cross-sell looks for Health, Life and Motor cover.'],
    };
  },
};

/* ---------------- 4. Upcoming & Overdue Renewals ---------------- */

const renewals: ReportDef = {
  key: 'renewals',
  title: 'Upcoming & Overdue Renewals',
  description: 'Policies ending in the next 90 days or ended in the last 30, with the follow-ups recorded for each.',
  permission: 'policies.read',
  forAgents: true,
  columns: [
    { key: 'policyNumber', label: 'Policy no.', kind: 'text' },
    { key: 'customer', label: 'Policyholder', kind: 'text' },
    { key: 'mobile', label: 'Mobile', kind: 'text' },
    { key: 'type', label: 'Type', kind: 'text' },
    { key: 'insurer', label: 'Insurer', kind: 'text' },
    { key: 'renewalDate', label: 'Renewal date', kind: 'date' },
    { key: 'daysLeft', label: 'Days left', kind: 'number' },
    { key: 'bucket', label: 'When', kind: 'text' },
    { key: 'premium', label: 'Premium', kind: 'money' },
    { key: 'agent', label: 'Agent', kind: 'text' },
    { key: 'followUp', label: 'Follow-up status', kind: 'text' },
    { key: 'followUpDue', label: 'Follow-up due', kind: 'date' },
    { key: 'touchpoint', label: 'Last touchpoint note', kind: 'text' },
    { key: 'touchpoints', label: 'Touchpoints', kind: 'number' },
  ],
  count: () => tenantModels().Policy.countDocuments({ ...policyScope(), status: { $nin: ['Cancelled', 'Draft'] }, endDate: { $gte: new Date(Date.now() - 30 * DAY), $lte: new Date(Date.now() + 90 * DAY) } }),
  build: async () => {
    const { Policy, FollowUp } = tenantModels();
    const now = Date.now();
    const policies = await Policy.find({ ...policyScope(), status: { $nin: ['Cancelled', 'Draft'] }, endDate: { $gte: new Date(now - 30 * DAY), $lte: new Date(now + 90 * DAY) } }).select(POLICY_FIELDS).sort({ endDate: 1 }).limit(MAX_ROWS).lean();
    const [l, followUps] = await Promise.all([lookups(policies), FollowUp.find({ policyId: { $in: policies.map((p) => p._id) } }).select('policyId dueAt status outcome notes type updatedAt').sort({ dueAt: -1 }).lean()]);
    const fuBy = new Map<string, typeof followUps>();
    for (const f of followUps) fuBy.set(f.policyId.toString(), [...(fuBy.get(f.policyId.toString()) ?? []), f]);
    const rows: Row[] = policies.map((p) => {
      const left = Math.ceil((p.endDate.getTime() - now) / DAY);
      const fus = fuBy.get(p._id.toString()) ?? [];
      const pending = fus.filter((f) => f.status === 'Pending').sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())[0];
      const latest = fus[0];
      const noted = fus.find((f) => f.outcome || f.notes);
      const c = l.customer(p.customerId);
      return {
        policyNumber: p.policyNumber,
        customer: c?.name ?? null,
        mobile: c?.phone ?? null,
        type: p.type,
        insurer: p.insurer,
        renewalDate: day(p.endDate),
        daysLeft: left,
        bucket: left < 0 ? 'Overdue' : left <= 7 ? 'This week' : left <= 30 ? 'In 30 days' : left <= 60 ? 'In 60 days' : 'In 90 days',
        premium: rupees(p.premiumPaise),
        agent: l.agent(p.agentId),
        followUp: pending ? followUpStatus(pending) : latest ? followUpStatus(latest) : 'Not scheduled',
        followUpDue: day(pending?.dueAt ?? null),
        touchpoint: noted?.outcome || noted?.notes || null,
        touchpoints: fus.length,
      };
    });
    const count = (b: string) => rows.filter((r) => r.bucket === b).length;
    return {
      rows,
      kpis: [
        { label: 'Overdue', value: count('Overdue'), kind: 'number', note: 'Ended in the last 30 days' },
        { label: 'Due this week', value: count('This week'), kind: 'number' },
        { label: 'Next 90 days', value: rows.filter((r) => Number(r.daysLeft) >= 0).length, kind: 'number', note: `${rupees(rows.filter((r) => Number(r.daysLeft) >= 0).reduce((n, r) => n + (Number(r.premium) || 0) * 100, 0))?.toLocaleString('en-IN')} premium up for renewal` },
        { label: 'No follow-up yet', value: rows.filter((r) => r.followUp === 'Not scheduled').length, kind: 'number', note: 'Schedule one from the policy' },
      ],
      charts: [{ title: 'Renewals by window', kind: 'number', points: ['Overdue', 'This week', 'In 30 days', 'In 60 days', 'In 90 days'].map((b) => ({ label: b, value: count(b) })) }],
      notes: ['Touchpoints are the follow-ups recorded against the policy. Insuraa does not send renewal reminders automatically yet, so there is no delivery status.'],
    };
  },
};

/* ---------------- 5. Sub-Agent & Staff Performance ---------------- */

const teamPerformance: ReportDef = {
  key: 'team-performance',
  title: 'Sub-Agent & Staff Performance',
  description: 'Agents’ and sub-agents’ policies, premium, credit allocations and consumption, and staff logins.',
  permission: 'agents.read',
  forAgents: false,
  columns: [
    { key: 'name', label: 'Name', kind: 'text' },
    { key: 'kind', label: 'Role', kind: 'text' },
    { key: 'reportsTo', label: 'Reports to', kind: 'text' },
    { key: 'status', label: 'Status', kind: 'text' },
    { key: 'lastLogin', label: 'Last sign-in', kind: 'date' },
    { key: 'lastActive', label: 'Last active', kind: 'date' },
    { key: 'policies', label: 'Policies', kind: 'number' },
    { key: 'active', label: 'Active policies', kind: 'number' },
    { key: 'premium', label: 'Premium', kind: 'money' },
    { key: 'creditsAllocated', label: 'Credits allocated', kind: 'number' },
    { key: 'creditsUsed', label: 'Credits used', kind: 'number' },
    { key: 'consumption', label: 'Credit use %', kind: 'percent' },
    { key: 'commissionPaid', label: 'Commission paid', kind: 'money' },
    { key: 'commissionPending', label: 'Commission pending', kind: 'money' },
  ],
  count: async () => (await loadAgents()).length + (await Membership.countDocuments({ tenantId: getTenantId(), role: { $ne: 'agent' }, status: { $in: ['active', 'suspended'] } })),
  build: async () => {
    const { Policy, Commission } = tenantModels();
    const tenantId = getTenantId()!;
    const [agents, staff] = await Promise.all([loadAgents(), Membership.find({ tenantId, role: { $ne: 'agent' }, status: { $in: ['active', 'suspended'] } }).lean()]);
    const ids = agents.map((a) => a.id);
    const now = new Date();
    const [policyStats, created, commissions, users] = await Promise.all([
      Policy.aggregate<{ _id: Types.ObjectId; n: number; active: number; premium: number }>([
        { $match: { agentId: { $in: ids } } },
        { $group: { _id: '$agentId', n: { $sum: 1 }, premium: { $sum: '$premiumPaise' }, active: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'Active'] }, { $gte: ['$endDate', now] }] }, 1, 0] } } } },
      ]),
      Policy.aggregate<{ _id: Types.ObjectId; n: number; active: number; premium: number }>([
        { $match: { createdBy: { $in: staff.map((s) => s.userId) } } },
        { $group: { _id: '$createdBy', n: { $sum: 1 }, premium: { $sum: '$premiumPaise' }, active: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'Active'] }, { $gte: ['$endDate', now] }] }, 1, 0] } } } },
      ]),
      Commission.aggregate<{ _id: { a: Types.ObjectId; s: string }; payout: number; paid: number }>([{ $match: { agentId: { $in: ids }, status: { $ne: 'Cancelled' }, ...NOT_AGENCY_ONLY } }, { $group: { _id: { a: '$agentId', s: '$status' }, payout: { $sum: agentAmountExpr }, paid: { $sum: agentPaidExpr } } }]),
      User.find({ _id: { $in: staff.map((s) => s.userId) } }).select('name').lean(),
    ]);
    const pBy = new Map(policyStats.map((p) => [p._id.toString(), p]));
    const cBy = new Map(created.map((p) => [p._id.toString(), p]));
    // What was paid through recorded payouts counts as Paid, the rest stays due.
    const comm = (id: string, statuses: string[]) => commissions.filter((c) => c._id.a.toString() === id).reduce((n, c) => n + (statuses.includes(c._id.s) ? c.payout - c.paid : 0) + (statuses.includes('Paid') ? c.paid : 0), 0);
    const parents = new Map(agents.map((a) => [a.id.toString(), a.name]));
    const userName = new Map(users.map((u) => [u._id.toString(), u.name]));
    const rows: Row[] = [
      ...agents.map((a) => {
        const s = pBy.get(a.id.toString());
        const credits = a.membership ? PolicyCredits.agentView(a.membership) : null;
        const parent = a.profile?.parentAgentId ? (parents.get(a.profile.parentAgentId.toString()) ?? null) : null;
        return {
          name: a.name,
          kind: parent ? 'Sub-agent' : 'Agent',
          reportsTo: parent,
          status: a.status === 'active' ? (a.membership ? 'Active' : 'Active, no login') : 'Inactive',
          lastLogin: day(a.membership?.lastLoginAt ?? null),
          lastActive: day(a.membership?.lastActiveAt ?? null),
          policies: s?.n ?? 0,
          active: s?.active ?? 0,
          premium: rupees(s?.premium ?? 0),
          creditsAllocated: credits?.allocated ?? null,
          creditsUsed: credits?.used ?? null,
          consumption: credits && credits.allocated ? Math.round((credits.used / credits.allocated) * 1000) / 10 : null,
          commissionPaid: rupees(comm(a.id.toString(), ['Paid'])),
          commissionPending: rupees(comm(a.id.toString(), ['Pending', 'Approved'])),
        };
      }),
      ...staff.map((m) => {
        const s = cBy.get(m.userId.toString());
        return {
          name: userName.get(m.userId.toString()) ?? 'Member',
          kind: `Staff (${m.role})`,
          reportsTo: null,
          status: m.status === 'active' ? 'Active' : 'Suspended',
          lastLogin: day(m.lastLoginAt ?? null),
          lastActive: day(m.lastActiveAt ?? null),
          policies: s?.n ?? 0,
          active: s?.active ?? 0,
          premium: rupees(s?.premium ?? 0),
          creditsAllocated: null,
          creditsUsed: null,
          consumption: null,
          commissionPaid: null,
          commissionPending: null,
        };
      }),
    ];
    const agentRows = rows.filter((r) => String(r.kind).includes('gent'));
    const allocated = sum(agentRows, 'creditsAllocated');
    const used = sum(agentRows, 'creditsUsed');
    const weekAgo = new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10);
    return {
      rows,
      kpis: [
        { label: 'Agents & sub-agents', value: agentRows.length, kind: 'number', note: `${agentRows.filter((r) => r.kind === 'Sub-agent').length} sub-agents` },
        { label: 'Staff', value: rows.length - agentRows.length, kind: 'number', note: `${rows.filter((r) => !String(r.kind).includes('gent') && r.lastActive && String(r.lastActive) >= weekAgo).length} active this week` },
        { label: 'Credits allocated to agents', value: allocated, kind: 'number', note: `${used} used` },
        { label: 'Credit consumption', value: allocated ? Math.round((used / allocated) * 1000) / 10 : 0, kind: 'percent' },
      ],
      charts: [{ title: 'Premium by agent', kind: 'money', points: [...agentRows].sort((a, b) => (Number(b.premium) || 0) - (Number(a.premium) || 0)).slice(0, 8).map((r) => ({ label: String(r.name), value: Math.round(Number(r.premium) || 0) })) }],
      notes: ['Staff policies are those they added. Agents’ policies are those assigned to them.'],
    };
  },
};

/* ---------------- 6. AI Extraction & Credit Ledger ---------------- */

const aiLedger: ReportDef = {
  key: 'ai-ledger',
  title: 'AI Extraction & Credit Ledger',
  description: 'Every AI policy reading charged or refunded, every credit grant from a plan, and the running balance.',
  permission: 'billing.read',
  forAgents: false,
  columns: [
    { key: 'at', label: 'Date', kind: 'date' },
    { key: 'time', label: 'Time (IST)', kind: 'text' },
    { key: 'entry', label: 'Entry', kind: 'text' },
    { key: 'credits', label: 'Credits', kind: 'number' },
    { key: 'reason', label: 'Reason', kind: 'text' },
    { key: 'by', label: 'By', kind: 'text' },
    { key: 'paidFrom', label: 'Paid from', kind: 'text' },
    { key: 'reference', label: 'Reference', kind: 'text' },
    { key: 'usedAfter', label: 'Used this period (after)', kind: 'number' },
  ],
  count: () => AiCreditLedger.countDocuments({ tenantId: getTenantId() }),
  build: async () => {
    const tenantId = getTenantId()!;
    const [ledger, subs, tenant] = await Promise.all([
      AiCreditLedger.find({ tenantId }).sort({ createdAt: 1 }).limit(MAX_ROWS).lean(),
      Subscription.find({ tenantId }).select('planSnapshot policyCredits createdAt currentPeriodStart currentPeriodEnd').sort({ createdAt: 1 }).lean(),
      Tenant.findById(tenantId).select('entitlements lifecycle').lean(),
    ]);
    const memberIds = ledger.map((l) => l.membershipId).filter((m): m is Types.ObjectId => !!m);
    const [users, members] = await Promise.all([User.find({ _id: { $in: ledger.map((l) => l.userId).filter(Boolean) } }).select('name').lean(), Membership.find({ _id: { $in: memberIds } }).select('userId').lean()]);
    const userName = new Map(users.map((u) => [u._id.toString(), u.name]));
    const memberUser = new Map(members.map((m) => [m._id.toString(), m.userId.toString()]));
    const ist = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(11, 16);
    type Ev = { at: Date; row: Row; delta: number; reset?: boolean };
    const events: Ev[] = [
      ...ledger.map((l) => ({
        at: l.createdAt,
        delta: l.kind === 'debit' ? l.amount : -l.amount,
        row: {
          entry: l.kind === 'debit' ? 'AI reading charged' : 'Refund',
          credits: l.kind === 'debit' ? -l.amount : l.amount,
          reason: l.reason === 'POLICY_EXTRACTION' ? 'Policy PDF read' : l.reason.replace(/_/g, ' ').toLowerCase(),
          by: l.userId ? (userName.get(l.userId.toString()) ?? 'Member') : 'System',
          paidFrom: l.membershipId ? `Agent allocation (${userName.get(memberUser.get(l.membershipId.toString()) ?? '') ?? 'agent'})` : 'Company pool',
          reference: l.jobId.toString().slice(-8).toUpperCase(),
        } as Row,
      })),
      ...subs.map((s) => ({
        at: s.createdAt,
        delta: 0,
        reset: true,
        row: {
          entry: 'Credits granted',
          credits: s.policyCredits ?? null,
          reason: `${s.planSnapshot?.name ?? 'Plan'} purchased (${day(s.currentPeriodStart)} to ${day(s.currentPeriodEnd)})${s.policyCredits == null ? ': unlimited' : ''}`,
          by: 'Insuraa',
          paidFrom: '—',
          reference: s._id.toString().slice(-8).toUpperCase(),
        } as Row,
      })),
    ].sort((a, b) => a.at.getTime() - b.at.getTime());
    // Running "used this period": a plan purchase starts a new period at 0.
    let used = 0;
    const rows: Row[] = events.map((e) => {
      used = e.reset ? 0 : Math.max(0, used + e.delta);
      return { at: day(e.at), time: ist(e.at), ...e.row, usedAfter: used };
    });
    rows.reverse();
    const view = tenant ? PolicyCredits.companyView(tenant) : null;
    const debits = ledger.filter((l) => l.kind === 'debit').length;
    const refunds = ledger.filter((l) => l.kind === 'refund').length;
    const byMonth = new Map<string, number>();
    for (const l of ledger) if (l.kind === 'debit') byMonth.set(month(l.createdAt), (byMonth.get(month(l.createdAt)) ?? 0) + 1);
    return {
      rows,
      kpis: [
        { label: 'PDFs read', value: debits, kind: 'number' },
        { label: 'Refunded', value: refunds, kind: 'number', note: 'Failures on our side' },
        { label: 'Credits used (this period)', value: view?.used ?? 0, kind: 'number', note: view?.total == null ? 'Unlimited plan' : `of ${view.total.toLocaleString('en-IN')}` },
        { label: 'Credits left', value: view?.remaining == null ? 'Unlimited' : view.remaining, kind: view?.remaining == null ? 'text' : 'number' },
      ],
      charts: [{ title: 'PDFs read per month', kind: 'number', points: [...byMonth].slice(-12).map(([label, value]) => ({ label, value })) }],
      notes: ['The ledger cannot be edited: every charge and refund is recorded once, with who did it. AI token counts are not recorded by Insuraa, so they are not shown.'],
    };
  },
};

const REPORTS: ReportDef[] = [policyRegister, expectedCommission, clientPortfolio, renewals, teamPerformance, aiLedger];

const allowed = (r: ReportDef) => {
  const ctx = getContext();
  if (ctx?.agentId && !r.forAgents) return false;
  return (ctx?.permissions ?? []).includes(r.permission);
};

/** The hub: the reports this member may open, with their row counts. */
export const hub = async () =>
  Promise.all(
    REPORTS.filter(allowed).map(async (r) => ({ key: r.key, title: r.title, description: r.description, count: await r.count().catch(() => 0) }))
  );

const find = (key: string) => {
  const r = REPORTS.find((x) => x.key === key);
  if (!r || !allowed(r)) throw ApiError.notFound('Report not found.');
  return r;
};

/** One report: KPIs, charts and one page of rows (filtered by `search` across the text columns). */
export const view = async (key: string, q: { page: number; limit: number; search?: string }) => {
  const r = find(key);
  const data = await r.build();
  const needle = q.search?.trim().toLowerCase();
  const rows = needle ? data.rows.filter((row) => r.columns.some((c) => String(row[c.key] ?? '').toLowerCase().includes(needle))) : data.rows;
  const start = (q.page - 1) * q.limit;
  return {
    key: r.key,
    title: r.title,
    description: r.description,
    columns: r.columns,
    kpis: data.kpis,
    charts: data.charts ?? [],
    notes: data.notes ?? [],
    rows: rows.slice(start, start + q.limit),
    total: rows.length,
    page: q.page,
    limit: q.limit,
    truncated: data.rows.length >= MAX_ROWS,
    generatedAt: new Date().toISOString(),
  };
};

/** The CSV rows: a header, then every row (money in rupees). */
export const exportRows = async (key: string, search?: string) => {
  const r = find(key);
  const data = await r.build();
  const needle = search?.trim().toLowerCase();
  const rows = needle ? data.rows.filter((row) => r.columns.some((c) => String(row[c.key] ?? '').toLowerCase().includes(needle))) : data.rows;
  return {
    fileName: `${r.key}-${indiaDay(new Date())}.csv`,
    rows: [r.columns.map((c) => (c.kind === 'money' ? `${c.label} (Rs)` : c.label)), ...rows.map((row) => r.columns.map((c) => row[c.key] ?? ''))],
    truncated: data.rows.length >= MAX_ROWS,
  };
};
