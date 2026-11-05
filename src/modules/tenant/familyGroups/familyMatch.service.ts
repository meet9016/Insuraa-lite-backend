/**
 * Family recommendations: which household (family group) a person or policy probably belongs to,
 * which people a household is probably missing, and households that could be created from records
 * that are already there. Suggestions only: nothing here links, merges or creates anything; the
 * user confirms every change through familyGroup.service.ts.
 *
 * Signals and their weight
 *   strong      the customer is already a member; another policy of the customer is in the group;
 *               the same full mobile number; the same full email address
 *   supporting  a masked mobile ("XXXXXX9901") whose visible digits fit one of the household's
 *               numbers; an insured person, nominee or policyholder with the same name as a member
 *   weak        the same surname (only ever shown next to other reasons)
 * Confidence: High = at least one strong signal; Medium = two or more supporting signals;
 * Low = one supporting signal. Weak signals alone are never suggested.
 *
 * Masked numbers are hints, never proof: four matching digits do not make two people the same.
 * Everything is read through the tenant models, so only the current company's records are used, and
 * for agents only their own customers, families and the policies they can see (customerAccess.ts).
 * Records saved before the matching keys existed get them on first use (ensureKeys, once per
 * company per server run).
 */
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { ApiError } from '../../../core/http/apiError.js';
import { MobileInfo, maskedFits, mobileKeys, normalizeName, parseEmail, parseMobile, sameName, showMobile, surnameOf } from '../../../core/validation/contact.js';
import { RELATIONSHIPS, familyKeys } from './familyGroup.model.js';
import { policyScope } from '../policies/policyAccess.js';
import { customerScope, familyScope } from '../customers/customerAccess.js';

export type Confidence = 'High' | 'Medium' | 'Low';
export interface Reason {
  strength: 'strong' | 'supporting' | 'weak';
  text: string;
}
export interface FamilySuggestion {
  groupId: string;
  name: string;
  memberCount: number;
  confidence: Confidence;
  reasons: Reason[];
}
export interface PersonSignals {
  /** Policyholder, insured persons and nominee, with the relationship printed next to them. */
  people?: { name?: string | null; relationship?: string | null; role: 'policyholder' | 'insured' | 'nominee' }[];
  mobile?: string | null;
  email?: string | null;
  /** Existing customers this person is (or may be). */
  customerIds?: string[];
  /** Policy being looked at (its own group is not suggested back). */
  policyId?: string | null;
  excludeGroupId?: string | null;
}

type Relationship = (typeof RELATIONSHIPS)[number];

const keyed = new Set<string>();
/** Adds the matching keys to customers and family groups saved before they existed. */
export const ensureKeys = async () => {
  const tenant = getTenantId()?.toString();
  if (!tenant || keyed.has(tenant)) return;
  const { Customer, FamilyGroup } = tenantModels();
  for (;;) {
    const rows = await Customer.find({ phoneLast4: { $exists: false } }).select('phone').limit(500).lean();
    if (!rows.length) break;
    await Customer.bulkWrite(rows.map((c) => ({ updateOne: { filter: { _id: c._id }, update: { $set: mobileKeys(c.phone) } } })));
    if (rows.length < 500) break;
  }
  const groups = await FamilyGroup.find({ phoneKeys: { $exists: false } }).limit(2000).lean();
  if (groups.length) await FamilyGroup.bulkWrite(groups.map((g) => ({ updateOne: { filter: { _id: g._id }, update: { $set: familyKeys(g) } } })));
  keyed.add(tenant);
};

/** Printed relationship wording -> one of RELATIONSHIPS ("Other" when unknown). */
export const toRelationship = (text?: string | null): Relationship => {
  const t = (text ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const map: [RegExp, Relationship][] = [
    [/^(self|proposer|policyholder|insured|primary)/, 'Self'],
    [/^husband/, 'Husband'],
    [/^wife/, 'Wife'],
    [/^spouse/, 'Spouse'],
    [/^(fatherinlaw|fil)$/, 'Father-in-law'],
    [/^(motherinlaw|mil)$/, 'Mother-in-law'],
    [/^father/, 'Father'],
    [/^mother/, 'Mother'],
    [/^(son|male child|child1son)/, 'Son'],
    [/^daughter/, 'Daughter'],
    [/^brother/, 'Brother'],
    [/^sister/, 'Sister'],
    [/^grandfather/, 'Grandfather'],
    [/^grandmother/, 'Grandmother'],
    [/^grandson/, 'Grandson'],
    [/^granddaughter/, 'Granddaughter'],
  ];
  return map.find(([rx]) => rx.test(t))?.[1] ?? 'Other';
};

export const confidenceOf = (reasons: Reason[]): Confidence | null => {
  if (reasons.some((r) => r.strength === 'strong')) return 'High';
  const supporting = reasons.filter((r) => r.strength === 'supporting').length;
  if (supporting >= 2) return 'Medium';
  if (supporting === 1) return 'Low';
  return null;
};

const RANK: Record<Confidence, number> = { High: 3, Medium: 2, Low: 1 };

type KeyedGroup = { members: { customerId?: Types.ObjectId | null }[]; phoneKeys: string[]; last4Keys: string[]; emailKeys: string[] };
/** A household's numbers and emails, including those of its members' customer records. */
const withCustomerKeys = async <G extends KeyedGroup>(groups: G[]): Promise<G[]> => {
  const ids = groups.flatMap((g) => g.members.map((m) => m.customerId).filter((c): c is Types.ObjectId => !!c));
  if (!ids.length) return groups;
  const customers = await tenantModels().Customer.find({ _id: { $in: ids } }).select('phoneDigits phoneLast4 phoneMasked email').lean();
  const byId = new Map(customers.map((c) => [c._id.toString(), c]));
  const uniq = (v: (string | null | undefined)[]) => [...new Set(v.filter((x): x is string => !!x))];
  return groups.map((g) => {
    const linked = g.members.map((m) => (m.customerId ? byId.get(m.customerId.toString()) : undefined)).filter(Boolean);
    return {
      ...g,
      phoneKeys: uniq([...g.phoneKeys, ...linked.map((c) => (c!.phoneMasked ? null : c!.phoneDigits))]),
      last4Keys: uniq([...g.last4Keys, ...linked.map((c) => (c!.phoneMasked ? null : c!.phoneLast4))]),
      emailKeys: uniq([...g.emailKeys, ...linked.map((c) => c!.email)]),
    };
  });
};
const ROLE: Record<string, string> = { policyholder: 'policyholder', insured: 'insured', nominee: 'nominee' };

/** Households the person probably belongs to, best first (at most 5). */
export const suggestGroups = async (s: PersonSignals): Promise<FamilySuggestion[]> => {
  await ensureKeys();
  const { FamilyGroup, Policy } = tenantModels();
  const mobile = parseMobile(s.mobile);
  const email = parseEmail(s.email);
  const customerIds = (s.customerIds ?? []).filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
  const people = (s.people ?? []).filter((p) => normalizeName(p.name).length >= 3);
  const names = [...new Set(people.map((p) => normalizeName(p.name)))];

  // Groups that already hold another policy of these customers.
  const viaPolicies = customerIds.length
    ? await Policy.find({ ...policyScope(), customerId: { $in: customerIds }, familyGroupId: { $ne: null }, ...(s.policyId && Types.ObjectId.isValid(s.policyId) ? { _id: { $ne: new Types.ObjectId(s.policyId) } } : {}) })
        .select('familyGroupId policyNumber')
        .limit(50)
        .lean()
    : [];
  // Customers with the same full number / email (their families are candidates too).
  const contactOr: Record<string, unknown>[] = [];
  if (mobile?.digits) contactOr.push({ phoneDigits: mobile.digits });
  if (mobile?.masked && mobile.last4) contactOr.push({ phoneMasked: false, phoneLast4: mobile.last4 });
  if (email?.email) contactOr.push({ email: email.email });
  const contacts = contactOr.length ? await tenantModels().Customer.find({ $and: [{ $or: contactOr }, await customerScope()] }).select('_id').limit(50).lean() : [];
  const or: Record<string, unknown>[] = [];
  if (customerIds.length || contacts.length) or.push({ 'members.customerId': { $in: [...customerIds, ...contacts.map((c) => c._id)] } });
  if (viaPolicies.length) or.push({ _id: { $in: viaPolicies.map((p) => p.familyGroupId) } });
  if (mobile?.digits) or.push({ phoneKeys: mobile.digits });
  if (mobile?.masked && mobile.last4) or.push({ last4Keys: mobile.last4 });
  if (email?.email) or.push({ emailKeys: email.email });
  if (names.length) or.push({ nameKeys: { $in: names } });
  if (!or.length) return [];
  const filter: Record<string, unknown> = { $or: or };
  if (s.excludeGroupId && Types.ObjectId.isValid(s.excludeGroupId)) filter._id = { $ne: new Types.ObjectId(s.excludeGroupId) };
  const groups = await withCustomerKeys(await FamilyGroup.find({ ...filter, ...familyScope() }).limit(30).lean());

  const out: FamilySuggestion[] = [];
  for (const g of groups) {
    const reasons: Reason[] = [];
    const memberByCustomer = g.members.find((m) => m.customerId && customerIds.some((c) => c.equals(m.customerId!)));
    if (memberByCustomer) reasons.push({ strength: 'strong', text: `${memberByCustomer.name} is already a member (linked customer).` });
    const linked = viaPolicies.filter((p) => p.familyGroupId?.equals(g._id));
    if (linked.length) reasons.push({ strength: 'strong', text: `Another policy of this customer is in this family (${linked.map((p) => p.policyNumber).slice(0, 3).join(', ')}).` });
    if (mobile?.digits && g.phoneKeys.includes(mobile.digits)) reasons.push({ strength: 'strong', text: `Same mobile number (${showMobile(mobile.digits)}).` });
    if (email?.email && g.emailKeys.includes(email.email)) reasons.push({ strength: 'strong', text: `Same email address (${email.email}).` });
    if (mobile?.masked && g.phoneKeys.some((k) => maskedFits(mobile, k))) {
      reasons.push({ strength: 'supporting', text: mobile.last4 ? `Same last four mobile digits: ${mobile.last4}.` : `The visible mobile digits (${mobile.raw}) fit a family number.` });
    }
    const seen = new Set<string>();
    for (const p of people) {
      const member = g.members.find((m) => sameName(m.name, p.name));
      if (!member || seen.has(member._id.toString())) continue;
      seen.add(member._id.toString());
      const printed = p.relationship ? ` (${p.relationship} on this policy)` : '';
      reasons.push({ strength: 'supporting', text: `${member.name}${printed}, the ${ROLE[p.role]}, is a member as ${member.relationship}.` });
    }
    if (reasons.length) {
      const surnames = new Set(g.members.map((m) => surnameOf(m.name)).filter(Boolean));
      const shared = people.map((p) => surnameOf(p.name)).find((n) => n && surnames.has(n));
      if (shared) reasons.push({ strength: 'weak', text: `Same surname (${shared}).` });
    }
    const confidence = confidenceOf(reasons);
    if (confidence) out.push({ groupId: g._id.toString(), name: g.name, memberCount: g.members.length, confidence, reasons });
  }
  return out.sort((a, b) => RANK[b.confidence] - RANK[a.confidence] || b.reasons.length - a.reasons.length).slice(0, 5);
};

export interface SuggestedPerson {
  name: string;
  relationship: Relationship;
  gender: string | null;
  dateOfBirth: string | null;
  customerId: string | null;
  mobile: string | null;
  email: string | null;
  confidence: Confidence;
  reasons: string[];
}

const day = (d?: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/**
 * For one household: people probably missing from it (insured persons / policyholders of its
 * policies, customers sharing its mobile numbers or emails) and policies probably belonging to it
 * (other policies of its member customers, or of customers with the household's numbers).
 */
export const suggestForGroup = async (groupId: string) => {
  await ensureKeys();
  const found = Types.ObjectId.isValid(groupId) ? await tenantModels().FamilyGroup.findOne({ _id: new Types.ObjectId(groupId), ...familyScope() }).lean() : null;
  if (!found) throw ApiError.notFound('Family group not found');
  const [g] = await withCustomerKeys([found]);
  return suggestFor(g, { familyGroupId: g._id }, 'which is in this family');
};

/**
 * For a household being created from these customers: the people on their policies, customers
 * sharing their mobile numbers or emails, and their policies not in a family yet.
 */
export const suggestForPeople = async (customerIds: string[]) => {
  await ensureKeys();
  const ids = customerIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
  const customers = await tenantModels().Customer.find({ $and: [{ _id: { $in: ids } }, await customerScope()] }).select('name phone email').lean();
  const members = customers.map((c) => ({ name: c.name, customerId: c._id, mobile: c.phone, email: c.email ?? null }));
  const keys = familyKeys({ primaryContactMobile: null, secondaryMobile: null, email: null, members: members as never });
  return suggestFor({ members, ...keys }, { customerId: { $in: ids } }, 'of a selected member');
};

interface Household {
  members: { name: string; customerId?: Types.ObjectId | null }[];
  phoneKeys: string[];
  emailKeys: string[];
  last4Keys: string[];
}

const suggestFor = async (g: Household, own: Record<string, unknown>, ownLabel: string) => {
  const { Policy, Customer } = tenantModels();
  const isMember = (name?: string | null, customerId?: Types.ObjectId | null) =>
    g.members.some((m) => (customerId && m.customerId?.equals(customerId)) || sameName(m.name, name));
  const people = new Map<string, SuggestedPerson>();
  const add = (key: string, person: Omit<SuggestedPerson, 'reasons' | 'confidence'>, reason: string, confidence: Confidence) => {
    const entry = people.get(key);
    if (entry) {
      if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
      if (RANK[confidence] > RANK[entry.confidence]) entry.confidence = confidence;
    } else people.set(key, { ...person, confidence, reasons: [reason] });
  };

  // 1. People on the household's own policies (explicit relationship data on the policy).
  const cScope = await customerScope();
  const policies = await Policy.find({ ...own, ...policyScope() }).select('policyNumber customerId insuredPersons').limit(200).lean();
  const holders = await Customer.find({ _id: { $in: policies.map((p) => p.customerId) } }).select('name phone email gender dateOfBirth').lean();
  const holderById = new Map(holders.map((c) => [c._id.toString(), c]));
  for (const p of policies) {
    const holder = holderById.get(p.customerId.toString());
    if (holder && !isMember(holder.name, holder._id)) {
      add(`c:${holder._id}`, { name: holder.name, relationship: 'Other', gender: holder.gender ?? null, dateOfBirth: day(holder.dateOfBirth), customerId: holder._id.toString(), mobile: holder.phone, email: holder.email ?? null }, `Policyholder of ${p.policyNumber}, ${ownLabel}.`, 'High');
    }
    for (const ip of p.insuredPersons ?? []) {
      if (!ip.name || isMember(ip.name)) continue;
      const linkedHolder = holder && sameName(holder.name, ip.name) ? holder : null;
      const key = linkedHolder ? `c:${linkedHolder._id}` : `n:${normalizeName(ip.name)}`;
      add(key, { name: ip.name, relationship: toRelationship(ip.relationship), gender: ip.gender ?? null, dateOfBirth: day(ip.dateOfBirth), customerId: linkedHolder?._id.toString() ?? null, mobile: linkedHolder?.phone ?? null, email: linkedHolder?.email ?? null }, `Insured${ip.relationship ? ` as ${ip.relationship}` : ''} on ${p.policyNumber}.`, 'High');
    }
  }

  // 2. Customers sharing the household's full numbers or emails (strong); masked numbers that fit
  //    a household number with the same surname (supporting + weak: Low).
  const memberIds = g.members.map((m) => m.customerId).filter((c): c is Types.ObjectId => !!c);
  const or: Record<string, unknown>[] = [];
  if (g.phoneKeys.length) or.push({ phoneDigits: { $in: g.phoneKeys } });
  if (g.emailKeys.length) or.push({ email: { $in: g.emailKeys } });
  if (g.last4Keys.length) or.push({ phoneMasked: true, phoneLast4: { $in: g.last4Keys } });
  const contacts = or.length ? await Customer.find({ $and: [{ $or: or, _id: { $nin: memberIds } }, cScope] }).select('name phone phoneDigits phoneMasked email gender dateOfBirth').limit(30).lean() : [];
  const surnames = new Set(g.members.map((m) => surnameOf(m.name)).filter(Boolean));
  for (const c of contacts) {
    if (isMember(c.name, c._id)) continue;
    const base = { name: c.name, relationship: 'Other' as Relationship, gender: c.gender ?? null, dateOfBirth: day(c.dateOfBirth), customerId: c._id.toString(), mobile: c.phone, email: c.email ?? null };
    if (c.phoneDigits && g.phoneKeys.includes(c.phoneDigits)) add(`c:${c._id}`, base, `Same mobile number as the family (${showMobile(c.phoneDigits)}).`, 'High');
    else if (c.email && g.emailKeys.includes(c.email)) add(`c:${c._id}`, base, `Same email address as the family (${c.email}).`, 'High');
    else if (c.phoneMasked && surnames.has(surnameOf(c.name))) {
      const masked = parseMobile(c.phone) as MobileInfo;
      if (g.phoneKeys.some((k) => maskedFits(masked, k))) add(`c:${c._id}`, base, `Masked mobile ${c.phone} fits a family number, and the same surname. Check before adding.`, 'Low');
    }
  }

  // 3. Policies of member customers (and of customers with the household's numbers) not in it yet.
  const customerPool = [...memberIds, ...contacts.filter((c) => (c.phoneDigits && g.phoneKeys.includes(c.phoneDigits)) || (c.email && g.emailKeys.includes(c.email))).map((c) => c._id)];
  const loose = customerPool.length
    ? await Policy.find({ ...policyScope(), customerId: { $in: customerPool }, $or: [{ familyGroupId: null }, { familyGroupId: { $exists: false } }] }).select('policyNumber type insurer customerId endDate').limit(30).lean()
    : [];
  const owners = await Customer.find({ _id: { $in: loose.map((p) => p.customerId) } }).select('name').lean();
  const ownerName = new Map(owners.map((o) => [o._id.toString(), o.name]));
  return {
    people: [...people.values()].sort((a, b) => RANK[b.confidence] - RANK[a.confidence]),
    policies: loose.map((p) => ({
      _id: p._id.toString(),
      policyNumber: p.policyNumber,
      type: p.type,
      insurer: p.insurer,
      customerName: ownerName.get(p.customerId.toString()) ?? null,
      reason: memberIds.some((m) => m.equals(p.customerId)) ? 'Policy of a family member.' : 'Policy of a customer with the family’s mobile number or email.',
    })),
  };
};

export interface HouseholdProposal {
  key: string;
  /** new: create a family; existing: add to the family already holding some of these people. */
  kind: 'new' | 'existing';
  group: { id: string; name: string } | null;
  suggestedName: string;
  reasons: string[];
  customers: { id: string; name: string; phone: string; email: string | null }[];
  /** People insured on these policies who have no customer record. */
  people: { name: string; relationship: Relationship; gender: string | null; dateOfBirth: string | null; source: string }[];
  policies: { id: string; policyNumber: string; type: string; insurer: string | null; customerName: string | null }[];
  /** Customers to send with "Ignore" (every customer of the household, also those already in a family). */
  ignoreIds: string[];
}

const proposalKey = (customerIds: string[], policyIds: string[]) =>
  crypto.createHash('sha1').update([...customerIds].sort().join(',') + '|' + [...policyIds].sort().join(',')).digest('hex').slice(0, 16);

/**
 * Households that could be created (or completed) from existing records, using strong signals
 * only: customers sharing a full mobile number or email, and policies listing several insured
 * persons. Customers already in a family become an "add to existing family" proposal. Proposals
 * someone chose to ignore stay hidden until the household changes.
 */
export const discoverHouseholds = async (): Promise<HouseholdProposal[]> => {
  await ensureKeys();
  const { Customer, Policy, FamilyGroup } = tenantModels();
  const discoverScope = await customerScope();
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  const union = (a: string, b: string) => parent.set(find(a), find(b));
  const why = new Map<string, Set<string>>();
  const note = (id: string, text: string) => (why.get(id) ?? why.set(id, new Set()).get(id)!).add(text);

  const shared = async (field: 'phoneDigits' | 'email', label: (v: string) => string) => {
    const rows = await Customer.aggregate<{ _id: string; ids: Types.ObjectId[] }>([
      { $match: { ...discoverScope, [field]: { $type: 'string', $ne: '' } } },
      { $group: { _id: `$${field}`, ids: { $push: '$_id' }, n: { $sum: 1 } } },
      { $match: { n: { $gte: 2, $lte: 12 } } },
      { $limit: 200 },
    ]);
    for (const r of rows) {
      const ids = r.ids.map(String);
      for (const id of ids.slice(1)) union(ids[0], id);
      for (const id of ids) note(id, label(r._id));
    }
  };
  await shared('phoneDigits', (v) => `Same mobile number (${showMobile(v)}).`);
  await shared('email', (v) => `Same email address (${v}).`);

  // Policies with several insured persons and no family yet: the printed list is the household.
  const floaters = await Policy.find({ ...policyScope(), 'insuredPersons.1': { $exists: true }, $or: [{ familyGroupId: null }, { familyGroupId: { $exists: false } }] })
    .select('policyNumber type insurer customerId insuredPersons')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  for (const p of floaters) {
    const id = p.customerId.toString();
    if (!parent.has(id)) parent.set(id, id);
    note(id, `${p.policyNumber} insures ${p.insuredPersons!.length} people.`);
  }

  const clusters = new Map<string, string[]>();
  for (const id of parent.keys()) {
    const root = find(id);
    (clusters.get(root) ?? clusters.set(root, []).get(root)!).push(id);
  }
  const allIds = [...parent.keys()].map((id) => new Types.ObjectId(id));
  const [customers, groups, policies] = await Promise.all([
    Customer.find({ _id: { $in: allIds } }).select('name phone email familySuggestionIgnoredKey').lean(),
    FamilyGroup.find({ ...familyScope(), 'members.customerId': { $in: allIds } }).select('name members.customerId members.name').lean(),
    Policy.find({ ...policyScope(), customerId: { $in: allIds }, $or: [{ familyGroupId: null }, { familyGroupId: { $exists: false } }] }).select('policyNumber type insurer customerId insuredPersons').limit(500).lean(),
  ]);
  const byId = new Map(customers.map((c) => [c._id.toString(), c]));
  const groupOf = new Map<string, { id: string; name: string }>();
  const groupNames = new Map<string, string[]>();
  for (const g of groups) {
    groupNames.set(g._id.toString(), g.members.map((m) => m.name));
    for (const m of g.members) if (m.customerId) groupOf.set(m.customerId.toString(), { id: g._id.toString(), name: g.name });
  }

  const out: HouseholdProposal[] = [];
  for (const ids of clusters.values()) {
    const members = ids.filter((id) => byId.has(id));
    const outside = members.filter((id) => !groupOf.has(id));
    const mine = policies.filter((p) => members.includes(p.customerId.toString()));
    const multiPerson = mine.some((p) => (p.insuredPersons?.length ?? 0) >= 2);
    const existing = members.map((id) => groupOf.get(id)).find(Boolean) ?? null;
    // Something to do: for an existing family, people or policies not in it yet; for a new one, two
    // or more people (customers or insured persons).
    if (existing ? !outside.length && !mine.length : members.length < 2 && !multiPerson) continue;
    const custRows = (existing ? outside : members).map((id) => byId.get(id)!);
    const known = existing ? (groupNames.get(existing.id) ?? []) : [];
    const people: HouseholdProposal['people'] = [];
    for (const p of mine) {
      for (const ip of p.insuredPersons ?? []) {
        if (!ip.name || known.some((n) => sameName(n, ip.name)) || custRows.some((c) => sameName(c.name, ip.name)) || people.some((x) => sameName(x.name, ip.name))) continue;
        people.push({ name: ip.name, relationship: toRelationship(ip.relationship), gender: ip.gender ?? null, dateOfBirth: day(ip.dateOfBirth), source: `Insured on ${p.policyNumber}` });
      }
    }
    const policyRows = mine.map((p) => ({ id: p._id.toString(), policyNumber: p.policyNumber, type: p.type, insurer: p.insurer ?? null, customerName: byId.get(p.customerId.toString())?.name ?? null }));
    const key = proposalKey(custRows.map((c) => c._id.toString()), policyRows.map((p) => p.id));
    const memberRows = members.map((id) => byId.get(id)!);
    if (memberRows.every((c) => c.familySuggestionIgnoredKey === key)) continue;
    const surnames = [...custRows.map((c) => c.name), ...people.map((p) => p.name)].map(surnameOf).filter(Boolean);
    const top = surnames.sort((a, b) => surnames.filter((x) => x === b).length - surnames.filter((x) => x === a).length)[0];
    out.push({
      key,
      kind: existing ? 'existing' : 'new',
      group: existing,
      suggestedName: top ? `${top[0].toUpperCase()}${top.slice(1)} Family` : `${custRows[0]?.name ?? 'New'} Family`,
      reasons: [...new Set(members.flatMap((id) => [...(why.get(id) ?? [])]))].slice(0, 6),
      customers: custRows.map((c) => ({ id: c._id.toString(), name: c.name, phone: c.phone, email: c.email ?? null })),
      people,
      policies: policyRows,
      ignoreIds: memberRows.map((c) => c._id.toString()),
    });
  }
  return out.slice(0, 50);
};

/** Hides one proposal (until the household it describes changes). */
export const ignoreHousehold = async (key: string, customerIds: string[]) => {
  const ids = customerIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
  if (!ids.length) throw ApiError.badRequest('Nothing to ignore.');
  await tenantModels().Customer.updateMany({ $and: [{ _id: { $in: ids } }, await customerScope()] }, { $set: { familySuggestionIgnoredKey: key } });
  return { ignored: ids.length };
};
