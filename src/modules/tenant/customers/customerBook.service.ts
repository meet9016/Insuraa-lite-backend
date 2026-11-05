/**
 * Customer Book: the dashboard figures, the customer directory and a customer's full profile.
 * Every figure is counted from stored records, within what the member may see (staff: the whole
 * company; agents: their customers and the policies they can see — customerAccess.ts,
 * policyAccess.ts). Premium is the policy's total premium (paise); Cancelled policies are left out
 * of premium and renewals.
 *
 *   live            Active and not ended
 *   due (renewal)   live and ending in the next 30 days ("premium at risk")
 *   overdue         ended in the last 90 days (Active past its end, or Expired), not Cancelled
 *   unreachable     no usable mobile on file (missing, too short, or masked as printed on a PDF)
 *
 * The directory joins customers with their policy figures in memory (fine for thousands of
 * customers per company; see the report's limitations for very large books).
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { parseMobile } from '../../../core/validation/contact.js';
import { CatalogInsurer, InsurerGroup } from '../../platform/masters/masters.model.js';
import { listTypes } from '../../platform/masters/masters.match.js';
import { agentRefs } from '../agents/agent.directory.js';
import { policyScope } from '../policies/policyAccess.js';
import { effectiveStatus } from '../policies/policy.service.js';
import { ensurePolicyTypeCodes } from '../policies/policyTypes.js';
import { assertCustomerAccess, customerScope, familyScope, ownsCustomer } from './customerAccess.js';
import { findDuplicates } from './customerMatch.js';
import * as PortalService from '../portal/portal.service.js';

const DAY = 86_400_000;
const startOfToday = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

interface Stats {
  policies: number;
  livePolicies: number;
  premiumPaise: number;
  livePremiumPaise: number;
  insurers: Set<string>;
  agentIds: Set<string>;
  nextRenewal: { date: Date; policyNumber: string; policyId: string } | null;
  dueSoon: number;
  overdue: number;
}

/** Per-customer policy figures within the member's scope. */
const policyStats = async () => {
  await ensurePolicyTypeCodes();
  const { Policy } = tenantModels();
  const today = startOfToday();
  const in30 = new Date(today.getTime() + 30 * DAY);
  const ago90 = new Date(today.getTime() - 90 * DAY);
  const rows = await Policy.find(policyScope()).select('customerId policyNumber insurer premiumPaise status endDate agentId').lean();
  const stats = new Map<string, Stats>();
  for (const p of rows) {
    const key = p.customerId.toString();
    const s = stats.get(key) ?? stats.set(key, { policies: 0, livePolicies: 0, premiumPaise: 0, livePremiumPaise: 0, insurers: new Set(), agentIds: new Set(), nextRenewal: null, dueSoon: 0, overdue: 0 }).get(key)!;
    s.policies += 1;
    if (p.insurer) s.insurers.add(p.insurer);
    if (p.agentId) s.agentIds.add(p.agentId.toString());
    if (p.status === 'Cancelled') continue;
    s.premiumPaise += p.premiumPaise ?? 0;
    const live = p.status === 'Active' && p.endDate >= today;
    if (live) {
      s.livePolicies += 1;
      s.livePremiumPaise += p.premiumPaise ?? 0;
      if (!s.nextRenewal || p.endDate < s.nextRenewal.date) s.nextRenewal = { date: p.endDate, policyNumber: p.policyNumber, policyId: p._id.toString() };
      if (p.endDate < in30) s.dueSoon += 1;
    } else if ((p.status === 'Active' || p.status === 'Expired') && p.endDate < today && p.endDate >= ago90) s.overdue += 1;
  }
  return { stats, rows, today, in30, ago90 };
};

const reachable = (phone?: string | null) => !!parseMobile(phone)?.digits;

export const summary = async () => {
  const { Customer, InsuranceCompany } = tenantModels();
  const scope = await customerScope();
  const [{ stats, rows, today, in30, ago90 }, customers] = await Promise.all([policyStats(), Customer.find(scope).select('name phone createdAt').lean()]);
  const ids = new Set(customers.map((c) => c._id.toString()));
  let premium = 0;
  let atRisk = 0;
  let atRiskCount = 0;
  let overduePremium = 0;
  let overdueCount = 0;
  let firstDue: Date | null = null;
  const status: Record<string, number> = {};
  const byInsurer = new Map<string, { count: number; premiumPaise: number; companyId: string | null }>();
  const byType = new Map<string, { count: number; premiumPaise: number }>();
  const companyByName = new Map<string, string>();
  for (const p of rows) {
    const s = effectiveStatus(p as never);
    status[s] = (status[s] ?? 0) + 1;
    if (p.status === 'Cancelled') continue;
    const live = p.status === 'Active' && p.endDate >= today;
    if (live) {
      premium += p.premiumPaise ?? 0;
      if (p.endDate < in30) {
        atRisk += p.premiumPaise ?? 0;
        atRiskCount += 1;
        if (!firstDue || p.endDate < firstDue) firstDue = p.endDate;
      }
    } else if ((p.status === 'Active' || p.status === 'Expired') && p.endDate < today && p.endDate >= ago90) {
      overduePremium += p.premiumPaise ?? 0;
      overdueCount += 1;
    }
  }
  // Insurer and type mix (all non-cancelled policies in scope).
  const { Policy } = tenantModels();
  const mix = await Policy.find({ ...policyScope(), status: { $ne: 'Cancelled' } }).select('insurer insuranceCompanyId insuranceTypeCode premiumPaise').lean();
  for (const p of mix) {
    const key = p.insurer || 'Unknown';
    const e = byInsurer.get(key) ?? byInsurer.set(key, { count: 0, premiumPaise: 0, companyId: p.insuranceCompanyId?.toString() ?? null }).get(key)!;
    e.count += 1;
    e.premiumPaise += p.premiumPaise ?? 0;
    if (p.insuranceCompanyId) companyByName.set(key, p.insuranceCompanyId.toString());
    const t = p.insuranceTypeCode ?? 'Other';
    const te = byType.get(t) ?? byType.set(t, { count: 0, premiumPaise: 0 }).get(t)!;
    te.count += 1;
    te.premiumPaise += p.premiumPaise ?? 0;
  }
  // Groups (HDFC, ICICI, ...) through the company master's links to legal insurers.
  const companies = await InsuranceCompany.find({ _id: { $in: [...companyByName.values()].map((id) => new Types.ObjectId(id)) } }).select('catalogInsurerId').lean();
  const catalogIds = companies.map((c) => c.catalogInsurerId).filter((x): x is Types.ObjectId => !!x);
  const insurers = await CatalogInsurer.find({ _id: { $in: catalogIds } } as Record<string, unknown>).select('groupId legalName').lean<{ _id: Types.ObjectId; groupId: Types.ObjectId | null }[]>();
  const groups = await InsurerGroup.find({ _id: { $in: insurers.map((i) => i.groupId).filter(Boolean) } } as Record<string, unknown>).select('name').lean<{ _id: Types.ObjectId; name: string }[]>();
  const groupOfCompany = new Map<string, string>();
  for (const c of companies) {
    const ins = insurers.find((i) => c.catalogInsurerId && i._id.equals(c.catalogInsurerId));
    const g = ins?.groupId ? groups.find((x) => x._id.equals(ins.groupId!)) : undefined;
    if (g) groupOfCompany.set(c._id.toString(), g.name);
  }
  const byGroup = new Map<string, { count: number; premiumPaise: number }>();
  for (const [name, e] of byInsurer) {
    const g = (e.companyId && groupOfCompany.get(e.companyId)) || name;
    const ge = byGroup.get(g) ?? byGroup.set(g, { count: 0, premiumPaise: 0 }).get(g)!;
    ge.count += e.count;
    ge.premiumPaise += e.premiumPaise;
  }
  const typeNames = new Map((await listTypes(false)).map((t) => [t.code, t.name]));
  // New customers per month, last 12 months (India time).
  const months: { month: string; count: number }[] = [];
  const now = new Date();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push({ month: d.toISOString().slice(0, 7), count: 0 });
  }
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' });
  for (const c of customers) {
    const m = months.find((x) => x.month === fmt.format(c.createdAt).slice(0, 7));
    if (m) m.count += 1;
  }
  const inScope = [...stats.entries()].filter(([id]) => ids.has(id));
  const unreachable = customers.filter((c) => !reachable(c.phone));
  const unreachablePremium = unreachable.reduce((n, c) => n + (stats.get(c._id.toString())?.livePremiumPaise ?? 0), 0);
  const top = inScope
    .sort((a, b) => b[1].premiumPaise - a[1].premiumPaise)
    .slice(0, 5)
    .map(([id, s]) => ({ _id: id, name: customers.find((c) => c._id.toString() === id)?.name ?? '', policies: s.policies, premiumPaise: s.premiumPaise }));
  const sortDesc = <T extends { premiumPaise: number }>(m: Map<string, T>) => [...m.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.premiumPaise - a.premiumPaise);
  return {
    customers: customers.length,
    multiPolicy: inScope.filter(([, s]) => s.policies > 1).length,
    premiumUnderManagementPaise: premium,
    livePolicies: rows.filter((p) => p.status === 'Active' && p.endDate >= today).length,
    atRisk: { premiumPaise: atRisk, policies: atRiskCount, firstDue },
    overdue: { premiumPaise: overduePremium, policies: overdueCount },
    unreachable: { customers: unreachable.length, premiumPaise: unreachablePremium },
    top,
    statusBreakdown: status,
    newCustomersByMonth: months,
    byInsurer: sortDesc(byInsurer).map(({ name, count, premiumPaise }) => ({ name, count, premiumPaise })),
    byGroup: sortDesc(byGroup).map(({ name, count, premiumPaise }) => ({ name, count, premiumPaise })),
    byType: sortDesc(byType).map(({ name, count, premiumPaise }) => ({ code: name, name: typeNames.get(name) ?? name, count, premiumPaise })),
  };
};

export interface BookQuery {
  page: number;
  limit: number;
  search?: string;
  filter: 'all' | 'multi' | 'renewals' | 'overdue' | 'unreachable';
  sort: 'premium' | 'name' | 'policies' | 'renewal' | 'newest';
  dir?: 'asc' | 'desc';
}

export const directory = async (q: BookQuery) => {
  const { Customer, Policy, FamilyGroup } = tenantModels();
  const scope = await customerScope();
  const and: Record<string, unknown>[] = [scope];
  if (q.search?.trim()) {
    const term = q.search.trim();
    const rx = new RegExp(escapeRegex(term), 'i');
    const digits = term.replace(/\D/g, '');
    const byPolicy = await Policy.find({ ...policyScope(), policyNumber: rx }).select('customerId').limit(200).lean();
    and.push({ $or: [{ name: rx }, { email: rx }, { phone: rx }, ...(digits.length >= 4 ? [{ phoneDigits: { $regex: escapeRegex(digits) } }] : []), { _id: { $in: byPolicy.map((p) => p.customerId) } }] });
  }
  const [{ stats }, customers] = await Promise.all([policyStats(), Customer.find({ $and: and }).select('name phone email ownerAgentId createdAt').lean()]);
  let rows = customers.map((c) => ({ c, s: stats.get(c._id.toString()) }));
  if (q.filter === 'multi') rows = rows.filter((r) => (r.s?.policies ?? 0) > 1);
  if (q.filter === 'renewals') rows = rows.filter((r) => (r.s?.dueSoon ?? 0) > 0);
  if (q.filter === 'overdue') rows = rows.filter((r) => (r.s?.overdue ?? 0) > 0);
  if (q.filter === 'unreachable') rows = rows.filter((r) => !reachable(r.c.phone));
  const by = {
    premium: (a: (typeof rows)[number], b: (typeof rows)[number]) => (b.s?.premiumPaise ?? 0) - (a.s?.premiumPaise ?? 0),
    name: (a: (typeof rows)[number], b: (typeof rows)[number]) => a.c.name.localeCompare(b.c.name),
    policies: (a: (typeof rows)[number], b: (typeof rows)[number]) => (b.s?.policies ?? 0) - (a.s?.policies ?? 0),
    renewal: (a: (typeof rows)[number], b: (typeof rows)[number]) => (a.s?.nextRenewal?.date.getTime() ?? Infinity) - (b.s?.nextRenewal?.date.getTime() ?? Infinity),
    newest: (a: (typeof rows)[number], b: (typeof rows)[number]) => b.c.createdAt.getTime() - a.c.createdAt.getTime(),
  }[q.sort];
  // Each sort's usual direction (premium, policies, newest: high first; name, renewal: A-Z / soonest).
  const usual = ({ premium: 'desc', name: 'asc', policies: 'desc', renewal: 'asc', newest: 'desc' } as const)[q.sort];
  const flip = q.dir && q.dir !== usual ? -1 : 1;
  const noRenewal = (r: (typeof rows)[number]) => (q.sort === 'renewal' && !r.s?.nextRenewal ? 1 : 0);
  // Customers with no renewal date stay last in both directions.
  rows.sort((a, b) => noRenewal(a) - noRenewal(b) || flip * by(a, b) || a.c.name.localeCompare(b.c.name));
  const total = rows.length;
  const page = rows.slice((q.page - 1) * q.limit, q.page * q.limit);
  const ids = page.map((r) => r.c._id);
  const [families, agents] = await Promise.all([
    FamilyGroup.find({ ...familyScope(), 'members.customerId': { $in: ids } }).select('name members.customerId').lean(),
    agentRefs([...new Set(page.flatMap((r) => [...(r.s?.agentIds ?? []), r.c.ownerAgentId?.toString() ?? ''].filter(Boolean)))].map((id) => new Types.ObjectId(id))),
  ]);
  return {
    customers: page.map(({ c, s }) => {
      const fam = families.find((f) => f.members.some((m) => m.customerId?.equals(c._id)));
      const agentIds = [...(s?.agentIds ?? [])];
      return {
        _id: c._id.toString(),
        name: c.name,
        phone: c.phone,
        email: c.email ?? null,
        reachable: reachable(c.phone),
        policies: s?.policies ?? 0,
        livePolicies: s?.livePolicies ?? 0,
        premiumPaise: s?.premiumPaise ?? 0,
        insurers: [...(s?.insurers ?? [])],
        nextRenewal: s?.nextRenewal ?? null,
        dueSoon: s?.dueSoon ?? 0,
        overdue: s?.overdue ?? 0,
        agents: agentIds.map((id) => agents.get(id)).filter(Boolean).map((a) => ({ _id: a!._id.toString(), name: a!.name })),
        owner: c.ownerAgentId ? (agents.get(c.ownerAgentId.toString())?.name ?? 'Agent') : null,
        family: fam ? { _id: fam._id.toString(), name: fam.name } : null,
        createdAt: c.createdAt,
      };
    }),
    total,
    page: q.page,
    limit: q.limit,
    totalPages: Math.max(1, Math.ceil(total / q.limit)),
  };
};

/** Everything about one customer the member may see. */
export const profile = async (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid customer id.');
  await assertCustomerAccess(id);
  const { Customer, Policy, FamilyGroup, FollowUp } = tenantModels();
  const customer = await Customer.findById(id).lean();
  if (!customer) throw ApiError.notFound('Customer not found');
  await ensurePolicyTypeCodes();
  const policies = await Policy.find({ ...policyScope(), customerId: customer._id }).select('-history -source').sort({ endDate: -1 }).lean();
  const [families, followUps, agents, types, duplicates, portal] = await Promise.all([
    FamilyGroup.find({ ...familyScope(), 'members.customerId': customer._id }).select('name members primaryMemberId').lean(),
    FollowUp.find({ policyId: { $in: policies.map((p) => p._id) } }).select('-history').sort({ dueAt: -1 }).limit(50).lean(),
    agentRefs([...policies.map((p) => p.agentId), customer.ownerAgentId]),
    listTypes(false),
    findDuplicates(customer, customer._id),
    PortalService.list(id),
  ]);
  const typeName = new Map(types.map((t) => [t.code, t.name]));
  const insured = new Map<string, { name: string; relationships: Set<string>; policies: string[] }>();
  for (const p of policies) {
    for (const ip of p.insuredPersons ?? []) {
      const key = ip.name.trim().toLowerCase();
      const e = insured.get(key) ?? insured.set(key, { name: ip.name, relationships: new Set(), policies: [] }).get(key)!;
      if (ip.relationship) e.relationships.add(ip.relationship);
      e.policies.push(p.policyNumber);
    }
  }
  const today = startOfToday();
  const policyById = new Map(policies.map((p) => [p._id.toString(), p.policyNumber]));
  return {
    customer: { ...customer, reachable: reachable(customer.phone), owner: customer.ownerAgentId ? (agents.get(customer.ownerAgentId.toString())?.name ?? 'Agent') : null, canRename: ownsCustomer(customer) },
    totals: {
      policies: policies.length,
      livePolicies: policies.filter((p) => p.status === 'Active' && p.endDate >= today).length,
      premiumPaise: policies.filter((p) => p.status !== 'Cancelled').reduce((n, p) => n + (p.premiumPaise ?? 0), 0),
      insurers: [...new Set(policies.map((p) => p.insurer))],
    },
    policies: policies.map((p) => ({
      _id: p._id.toString(),
      policyNumber: p.policyNumber,
      type: p.type,
      typeName: typeName.get(p.insuranceTypeCode ?? p.type) ?? p.type,
      insurer: p.insurer,
      planName: p.planName ?? null,
      premiumPaise: p.premiumPaise,
      sumInsuredPaise: p.sumInsuredPaise,
      startDate: p.startDate,
      endDate: p.endDate,
      status: effectiveStatus(p),
      agent: p.agentId ? (agents.get(p.agentId.toString()) ?? null) : null,
      insuredPersons: (p.insuredPersons ?? []).map((ip) => ({ name: ip.name, relationship: ip.relationship ?? null })),
      nominee: p.nominee?.name ? { name: p.nominee.name, relationship: p.nominee.relationship ?? null } : null,
      familyGroupId: p.familyGroupId?.toString() ?? null,
    })),
    // Policy terms in date order: the customer's renewal history.
    renewals: [...policies].sort((a, b) => a.startDate.getTime() - b.startDate.getTime()).map((p) => ({ policyNumber: p.policyNumber, insurer: p.insurer, startDate: p.startDate, endDate: p.endDate, status: effectiveStatus(p) })),
    insuredPersons: [...insured.values()].map((e) => ({ name: e.name, relationships: [...e.relationships], policies: e.policies })),
    families: families.map((f) => ({ _id: f._id.toString(), name: f.name, relationship: f.members.find((m) => m.customerId?.equals(customer._id))?.relationship ?? null, members: f.members.map((m) => ({ name: m.name, relationship: m.relationship })) })),
    followUps: followUps.map((f) => ({ _id: f._id.toString(), dueAt: f.dueAt, status: f.status, effectiveStatus: f.status === 'Pending' && f.dueAt < new Date() ? 'Overdue' : f.status, type: f.type, notes: f.notes ?? null, outcome: f.outcome ?? null, policyNumber: policyById.get(f.policyId.toString()) ?? null })),
    duplicates,
    portalLinks: portal,
  };
};
