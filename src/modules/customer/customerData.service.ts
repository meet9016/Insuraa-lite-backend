/**
 * Read-only agency data for the signed-in customer (Insuraa Customer app, Phase 3).
 *
 * Runs only inside customerContext (link + agency checked on every request). Every query is limited
 * to the token's agency (tenantScopePlugin) AND to the linked Customer record (ownerFilter): a
 * customer only ever reads policies they hold, their own claims, and the family groups they belong to.
 * Nothing here calls staff services or the staff scope helpers (those fail closed in this context);
 * existing models and effectiveStatus() are reused, nothing is copied or written.
 *
 * Family privacy (REQUIREMENTS FR-FAM-01, D7): other members' names and relationships only; never their
 * contact details, dates of birth or policies. A member's "coverage" lists only the customer's OWN
 * policies on which that person is insured.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../core/http/apiError.js';
import { getTenantId } from '../../core/context/requestContext.js';
import { tenantModels } from '../../core/db/tenantModels.js';
import { normalizeName } from '../../core/validation/contact.js';
import { env } from '../../config/env.js';
import { IPolicy, PolicyStatus } from '../tenant/policies/policy.model.js';
import { getDocumentStore } from '../tenant/policies/policyDocuments.js';
import { prepareStored } from '../platform/storage/documentStorage.js';
import { loadAgents } from '../tenant/agents/agent.directory.js';
import { Tenant } from '../platform/tenants/tenant.model.js';
import { currentCustomer, ownerFilter } from './currentCustomer.js';
import { POLICY_BRIEF_FIELDS, POLICY_DETAIL_FIELDS, claimBrief, claimTimeline, dateOnly, daysFromToday, policyBrief, policyDetail, startOfTodayUtc } from './customerShapes.js';
import { ListPoliciesQuery, ListClaimsQuery } from './customerData.validation.js';

const DAY_MS = 86_400_000;
const notFound = (what: string) => ApiError.notFound(`${what} not found`);

/** The customer's policies (Draft excluded: not issued yet). */
const myPolicies = (): Record<string, unknown> => ({ ...ownerFilter(), status: { $ne: 'Draft' } });

/** Mongo filter for an effective status (Active past its end date counts as Expired). */
const effectiveStatusFilter = (status?: PolicyStatus): Record<string, unknown> => {
  const today = startOfTodayUtc();
  switch (status) {
    case undefined:
      return {};
    case 'Active':
      return { status: 'Active', endDate: { $gte: today } };
    case 'Expired':
      return { $or: [{ status: 'Expired' }, { status: 'Active', endDate: { $lt: today } }] };
    default:
      return { status };
  }
};

/** Contact details of an agent for customers (work phone / contact email first). Inactive: none. */
const agentContacts = async (ids: (Types.ObjectId | null | undefined)[]) => {
  const unique = [...new Map(ids.filter((i): i is Types.ObjectId => !!i).map((i) => [i.toString(), i])).values()];
  if (!unique.length) return new Map<string, { name: string; phone: string | null; email: string | null }>();
  const entries = await loadAgents(unique);
  return new Map(
    entries
      .filter((e) => e.status === 'active')
      .map((e) => [e.id.toString(), { name: e.name, phone: e.profile?.workPhone || e.user?.phone || null, email: e.profile?.contactEmail || null }])
  );
};

// ---------- policies ----------

export const listPolicies = async (q: ListPoliciesQuery) => {
  const { Policy } = tenantModels();
  const filter: Record<string, unknown> = { ...myPolicies(), ...effectiveStatusFilter(q.status), ...(q.type ? { type: q.type } : {}) };
  const [rows, total] = await Promise.all([
    Policy.find(filter).select(POLICY_BRIEF_FIELDS).sort({ endDate: 1, _id: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Policy.countDocuments(filter),
  ]);
  return { policies: rows.map((p) => policyBrief(p as IPolicy)), page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) };
};

const findMyPolicy = async (id: string, select: string) => {
  const filter: Record<string, unknown> = { _id: new Types.ObjectId(id), ...myPolicies() };
  const policy = await tenantModels().Policy.findOne(filter).select(select).lean();
  if (!policy) throw notFound('Policy');
  return policy as IPolicy;
};

export const getPolicy = async (id: string) => {
  const policy = await findMyPolicy(id, POLICY_DETAIL_FIELDS);
  const agents = await agentContacts([policy.agentId]);
  return policyDetail(policy, policy.agentId ? agents.get(policy.agentId.toString()) ?? null : null);
};

/** A PDF attached to one of the customer's policies (same store and checks as the PIN portal). */
export const openPolicyDocument = async (policyId: string, documentId: string) => {
  const policy = await findMyPolicy(policyId, 'documents');
  const doc = policy.documents?.find((d) => d.documentId === documentId);
  if (!doc) throw notFound('Document');
  const tenantId = getTenantId()!.toString();
  const content = await prepareStored(doc, doc.documentId, (range) => getDocumentStore().open(tenantId, doc.documentId, range));
  return { doc, content };
};

// ---------- renewals ----------

export type RenewalBucket = 'overdue' | 'due_30' | 'due_60' | 'due_90';
const bucketOf = (days: number): RenewalBucket => (days < 0 ? 'overdue' : days <= 30 ? 'due_30' : days <= 60 ? 'due_60' : 'due_90');

/** Policies ending between 30 days ago and 90 days ahead (not cancelled), soonest first. */
export const renewals = async () => {
  const today = startOfTodayUtc();
  const rows = await tenantModels()
    .Policy.find({ ...myPolicies(), status: { $in: ['Active', 'Expired', 'Lapsed'] }, endDate: { $gte: new Date(today.getTime() - 30 * DAY_MS), $lte: new Date(today.getTime() + 90 * DAY_MS) } })
    .select(POLICY_BRIEF_FIELDS)
    .sort({ endDate: 1 })
    .limit(200)
    .lean();
  return rows.map((p) => ({ ...policyBrief(p as IPolicy), bucket: bucketOf(daysFromToday(p.endDate)) }));
};

// ---------- claims (read-only) ----------

const policyRefs = async (ids: Types.ObjectId[]) => {
  const policies = await tenantModels().Policy.find({ _id: { $in: ids }, ...ownerFilter() }).select('policyNumber type insurer').lean();
  return new Map(policies.map((p) => [p._id.toString(), p]));
};

export const listClaims = async (q: ListClaimsQuery) => {
  const { Claim } = tenantModels();
  const filter: Record<string, unknown> = { ...ownerFilter() };
  if (q.open === 'true') filter.status = { $nin: ['Settled', 'Closed', 'Rejected'] };
  if (q.open === 'false') filter.status = { $in: ['Settled', 'Closed', 'Rejected'] };
  const [rows, total] = await Promise.all([Claim.find(filter).sort({ reportedDate: -1, _id: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), Claim.countDocuments(filter)]);
  const policies = await policyRefs(rows.map((c) => c.policyId));
  return { claims: rows.map((c) => claimBrief(c, policies.get(c.policyId.toString()))), page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) };
};

export const getClaim = async (id: string) => {
  const claim = await tenantModels().Claim.findOne({ _id: new Types.ObjectId(id), ...ownerFilter() }).lean();
  if (!claim) throw notFound('Claim');
  const policies = await policyRefs([claim.policyId]);
  return { ...claimBrief(claim, policies.get(claim.policyId.toString())), description: claim.description, timeline: claimTimeline(claim) };
};

// ---------- family (privacy-limited) ----------

const myGroups = () => {
  const { customerId } = currentCustomer();
  return tenantModels().FamilyGroup.find({ 'members.customerId': customerId }).sort({ name: 1 }).lean();
};

export const family = async () => {
  const { customerId } = currentCustomer();
  const groups = await myGroups();
  const counts = await tenantModels().Policy.aggregate<{ _id: Types.ObjectId; n: number }>([
    { $match: { ...myPolicies(), familyGroupId: { $in: groups.map((g) => g._id) } } },
    { $group: { _id: '$familyGroupId', n: { $sum: 1 } } },
  ]);
  const countByGroup = new Map(counts.map((c) => [c._id.toString(), c.n]));
  return groups.map((g) => ({
    id: g._id.toString(),
    name: g.name,
    myPoliciesCount: countByGroup.get(g._id.toString()) ?? 0,
    members: g.members.map((m) => ({
      id: m._id.toString(),
      name: m.name,
      relationship: m.relationship,
      isMe: !!m.customerId?.equals(customerId),
      isPrimary: !!g.primaryMemberId?.equals(m._id),
    })),
  }));
};

/** One member of one of the customer's family groups. Others: name + relationship + coverage on MY policies. */
export const familyMember = async (memberId: string) => {
  const { customerId } = currentCustomer();
  const groups = await myGroups();
  const group = groups.find((g) => g.members.some((m) => m._id.equals(memberId)));
  const member = group?.members.find((m) => m._id.equals(memberId));
  if (!group || !member) throw notFound('Family member');
  const isMe = !!member.customerId?.equals(customerId);
  const key = normalizeName(member.name);
  const mine = (await tenantModels().Policy.find(myPolicies()).select(POLICY_BRIEF_FIELDS).sort({ endDate: 1 }).lean()) as IPolicy[];
  const coveredBy = mine.filter((p) => isMe || (p.insuredPersons ?? []).some((ip) => normalizeName(ip.name) === key));
  return {
    id: member._id.toString(),
    name: member.name,
    relationship: member.relationship,
    isMe,
    isPrimary: !!group.primaryMemberId?.equals(member._id),
    familyGroup: { id: group._id.toString(), name: group.name },
    // Personal details only for the customer's own entry.
    gender: isMe ? member.gender ?? null : null,
    dateOfBirth: isMe ? dateOnly(member.dateOfBirth) : null,
    coveredBy: coveredBy.map((p) => policyBrief(p as IPolicy)),
  };
};

// ---------- agency ----------

export const agency = async () => {
  const tenant = await Tenant.findById(getTenantId()).select('name contact').lean();
  const withAgent: Record<string, unknown> = { ...myPolicies(), agentId: { $ne: null } };
  const agentIds = await tenantModels().Policy.distinct('agentId', withAgent);
  const contacts = await agentContacts(agentIds as Types.ObjectId[]);
  const perAgent = await tenantModels().Policy.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { ...myPolicies(), agentId: { $in: agentIds } } }, { $group: { _id: '$agentId', n: { $sum: 1 } } }]);
  const counts = new Map(perAgent.map((a) => [a._id.toString(), a.n]));
  const address = tenant?.contact?.address;
  return {
    name: tenant?.name ?? '',
    phone: tenant?.contact?.phone ?? null,
    address: address ? [address.line1, address.line2, address.city, address.state, address.pincode].filter(Boolean).join(', ') : null,
    supportContact: env.SUPPORT_CONTACT ?? null,
    agents: [...contacts.entries()].map(([id, c]) => ({ ...c, policiesCount: counts.get(id) ?? 0 })).sort((a, b) => b.policiesCount - a.policiesCount),
  };
};

// ---------- dashboard ----------

export const dashboard = async () => {
  const { Policy, Claim } = tenantModels();
  const today = startOfTodayUtc();
  const in60 = new Date(today.getTime() + 60 * DAY_MS);
  const activeFilter: Record<string, unknown> = { ...myPolicies(), ...effectiveStatusFilter('Active') };
  const [active, sums, renewalsDue, upcoming, openClaims, recentClaims, groups, tenant] = await Promise.all([
    Policy.countDocuments(activeFilter),
    Policy.aggregate<{ total: number }>([{ $match: activeFilter }, { $group: { _id: null, total: { $sum: '$sumInsuredPaise' } } }]),
    Policy.countDocuments({ ...activeFilter, endDate: { $gte: today, $lte: in60 } }),
    Policy.find({ ...activeFilter, endDate: { $gte: today, $lte: in60 } }).select(POLICY_BRIEF_FIELDS).sort({ endDate: 1 }).limit(3).lean(),
    Claim.countDocuments({ ...ownerFilter(), status: { $nin: ['Settled', 'Closed', 'Rejected'] } }),
    Claim.find(ownerFilter()).sort({ reportedDate: -1 }).limit(3).lean(),
    myGroups(),
    Tenant.findById(getTenantId()).select('name').lean(),
  ]);
  const policies = await policyRefs(recentClaims.map((c) => c.policyId));
  const members = new Set(groups.flatMap((g) => g.members.map((m) => m._id.toString())));
  return {
    agency: { name: tenant?.name ?? '' },
    counts: { activePolicies: active, renewalsDue60d: renewalsDue, openClaims, familyMembers: members.size },
    // Scope shown in the app: sum insured of ACTIVE policies the customer holds.
    totalSumInsuredPaise: sums[0]?.total ?? 0,
    upcomingRenewals: upcoming.map((p) => policyBrief(p as IPolicy)),
    recentClaims: recentClaims.map((c) => claimBrief(c, policies.get(c.policyId.toString()))),
  };
};

