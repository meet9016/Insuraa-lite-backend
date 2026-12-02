/**
 * Family group business logic for the current tenant.
 *
 * - Group names are unique in the organization (case-insensitive).
 * - Members: one "Self" per group; no duplicates (the same customer twice, or the same name with the
 *   same date of birth / both without one). A member linked to a customer must be a customer of
 *   THIS organization (looked up through the tenant models, so another company's id is not found).
 * - Policies are linked through policy.familyGroupId (assignPolicy / removePolicy). A policy is in at
 *   most one group; assigning it to another group moves it (recorded in the policy history).
 *   Membership and the policy's insured persons are kept separate: nothing here changes a policy's
 *   insured persons or a customer's record.
 * - Deleting a group unlinks its policies first (they are kept), then deletes the group.
 * - One household can hold policies with different policyholders, insurers, products and contact
 *   numbers. The primary member (primaryMemberId) is the household's main contact; relationships
 *   are counted from the member marked Self.
 * - A group can be created with policies already linked (policyIds), e.g. from a suggestion.
 * - Agents (Phase 3): manage only the families they own (or their sub-agents own: ownerAgentId,
 *   set when they create one), link only customers and policies they can see, and see only those
 *   policies inside a family (the others are counted, not shown). A policy in a family they don't
 *   own is never moved by them, and reassigning a policy never changes a family's owner.
 *   Family names are unique per owner, so agents never learn of each other's families.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { indiaDay } from '../../../core/http/csv.js';
import { getContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { escapeRegex } from '../../../core/validation/common.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { assertObjectId, currentAgentId, policyScope } from '../policies/policyAccess.js';
import { assertCustomerAccess, familyScope, newOwner } from '../customers/customerAccess.js';
import { effectiveStatus } from '../policies/policy.service.js';
import { FamilyMember, IFamilyGroup } from './familyGroup.model.js';
import { agentRefs } from '../agents/agent.directory.js';
import { ensureCodes } from '../codes/codes.js';
import * as RenewalService from '../renewals/renewal.service.js';
import { annualPremiumPaise, isOpen } from '../renewals/renewal.rules.js';
import { ExportFamilyGroupsQuery, FamilyGroupInput, ListFamilyGroupsQuery, MemberInput } from './familyGroup.validation.js';

const keyOf = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');
const sameName = (a: string, b: string) => keyOf(a) === keyOf(b);
const day = (d?: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');

const audit = (actorId: Types.ObjectId, action: string, groupId: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({
    actor: { kind: 'user', id: actorId.toString() },
    action: `tenant.family_group.${action}`,
    resourceType: 'FamilyGroup',
    resourceId: groupId.toString(),
    metadata: { tenantId: getContext()?.tenantId?.toString(), ...metadata },
  });

const load = async (id: string) => {
  assertObjectId(id, 'family group');
  const group = await tenantModels().FamilyGroup.findOne({ _id: new Types.ObjectId(id), ...familyScope() });
  if (!group) throw ApiError.notFound('Family group not found');
  return group;
};

const indexed = new Set<string>();
/** Names became unique per owner: drops the old company-wide unique name index once per company. */
const ensureFamilyIndexes = async () => {
  const tenant = getContext()?.tenantId?.toString();
  if (!tenant || indexed.has(tenant)) return;
  const { FamilyGroup } = tenantModels();
  const indexes = (await FamilyGroup.collection.indexes().catch(() => [])) as { name?: string }[];
  if (indexes.some((i) => i.name === 'tenantId_1_nameKey_1')) await FamilyGroup.collection.dropIndex('tenantId_1_nameKey_1').catch(() => undefined);
  await FamilyGroup.createIndexes().catch(() => undefined);
  indexed.add(tenant);
};

const duplicateName = (error: unknown) => {
  const e = error as { code?: number; keyPattern?: Record<string, unknown> };
  if (e.code === 11000 && e.keyPattern && 'code' in e.keyPattern) return ApiError.conflict('Another group already has this group code.', 'DUPLICATE_CODE');
  if (e.code === 11000) return ApiError.conflict('A family group with this name already exists.', 'DUPLICATE');
  return error;
};

/** Checks a member against the group's other members and the customer list. */
const checkMember = async (members: FamilyMember[], input: MemberInput, exceptId?: string) => {
  const others = members.filter((m) => m._id.toString() !== exceptId);
  if (input.relationship === 'Self' && others.some((m) => m.relationship === 'Self')) throw ApiError.badRequest('This group already has a member marked Self.', 'DUPLICATE_MEMBER');
  if (input.customerId) {
    if (!(await tenantModels().Customer.exists({ _id: new Types.ObjectId(input.customerId) }))) throw ApiError.badRequest('Customer not found in this organization.', 'CUSTOMER_NOT_FOUND');
    await assertCustomerAccess(input.customerId).catch(() => {
      throw ApiError.badRequest('Customer not found in this organization.', 'CUSTOMER_NOT_FOUND');
    });
    if (others.some((m) => m.customerId?.toString() === input.customerId)) throw ApiError.conflict('This customer is already a member of the group.', 'DUPLICATE_MEMBER');
  }
  if (others.some((m) => sameName(m.name, input.name) && day(m.dateOfBirth) === (input.dateOfBirth ?? ''))) {
    throw ApiError.conflict('A member with this name and date of birth is already in the group.', 'DUPLICATE_MEMBER');
  }
};

const memberValues = (input: MemberInput) => ({
  name: input.name,
  relationship: input.relationship,
  gender: input.gender ?? null,
  dateOfBirth: input.dateOfBirth ? new Date(input.dateOfBirth) : null,
  mobile: input.mobile || null,
  email: input.email || null,
  customerId: input.customerId ? new Types.ObjectId(input.customerId) : null,
  notes: input.notes || null,
});

/** The groups matching the page's search and size filter (the list and the export use this). */
const groupFilter = async (q: ExportFamilyGroupsQuery) => {
  const filter: Record<string, unknown> = { ...familyScope() };
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    filter.$or = [{ name: rx }, { code: rx }, { primaryContactName: rx }, { primaryContactMobile: rx }, { secondaryMobile: rx }, { 'members.name': rx }, { 'members.mobile': rx }];
  }
  if (q.size === 'small') filter['members.2'] = { $exists: false };
  if (q.size === 'large') filter['members.2'] = { $exists: true };
  if (q.size === 'nopolicies') filter._id = { $nin: await tenantModels().Policy.distinct('familyGroupId', { familyGroupId: { $ne: null } }) };
  return filter;
};

/** Codes are unique in the company, so an agent typing one could learn of other agents' groups. */
const assertMayTypeCode = (code?: string) => {
  if (code && currentAgentId()) throw ApiError.forbidden('Group codes are given automatically. Only your company can change one.', 'GROUP_CODE_LOCKED');
};

export const list = async (q: ListFamilyGroupsQuery) => {
  await ensureCodes();
  const { FamilyGroup, Policy } = tenantModels();
  const filter = await groupFilter(q);
  const dir = q.sortDir === 'desc' ? -1 : 1;
  const skip = (q.page - 1) * q.limit;
  const fields = '-phoneKeys -last4Keys -emailKeys -nameKeys';
  const pageOf = async () => {
    if (q.sortBy === 'members' || q.sortBy === 'policies') {
      // Counts aren't stored: sort the matching groups' ids by the count, then load one page.
      const keys = await FamilyGroup.find(filter).select('_id name members._id').lean();
      const n =
        q.sortBy === 'policies'
          ? new Map((await Policy.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { ...policyScope(), familyGroupId: { $in: keys.map((k) => k._id) } } }, { $group: { _id: '$familyGroupId', n: { $sum: 1 } } }])).map((c) => [c._id.toString(), c.n]))
          : new Map(keys.map((k) => [k._id.toString(), k.members.length]));
      keys.sort((a, b) => dir * ((n.get(a._id.toString()) ?? 0) - (n.get(b._id.toString()) ?? 0)) || a.name.localeCompare(b.name));
      const ids = keys.slice(skip, skip + q.limit).map((k) => k._id);
      const found = new Map((await FamilyGroup.find({ _id: { $in: ids } }).select(fields).lean()).map((g) => [g._id.toString(), g]));
      return { rows: ids.map((id) => found.get(id.toString())).filter((g): g is NonNullable<typeof g> => !!g), total: keys.length };
    }
    const sort: Record<string, 1 | -1> = q.sortBy === 'createdAt' ? { createdAt: dir, _id: 1 } : { name: q.sortBy === 'name' ? dir : 1, _id: 1 };
    const [rows, total] = await Promise.all([
      FamilyGroup.find(filter).select(fields).sort(sort).collation({ locale: 'en', strength: 2, numericOrdering: true }).skip(skip).limit(q.limit).lean(),
      FamilyGroup.countDocuments(filter),
    ]);
    return { rows, total };
  };
  const { rows, total } = await pageOf();
  const counts = await Policy.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { ...policyScope(), familyGroupId: { $in: rows.map((r) => r._id) } } }, { $group: { _id: '$familyGroupId', n: { $sum: 1 } } }]);
  const byId = new Map(counts.map((c) => [c._id.toString(), c.n]));
  return {
    groups: rows.map((g) => ({ ...g, memberCount: g.members.length, policyCount: byId.get(g._id.toString()) ?? 0 })),
    total,
    page: q.page,
    limit: q.limit,
    totalPages: Math.ceil(total / q.limit),
  };
};

const OPTIONS_LIMIT = 10_000;
/** Every group's code and name, for filters (all of them, not one page). */
export const options = async () => {
  await ensureCodes();
  const rows = await tenantModels().FamilyGroup.find(familyScope()).select('name code').sort({ name: 1, _id: 1 }).collation({ locale: 'en', strength: 2 }).limit(OPTIONS_LIMIT).lean();
  return rows.map((g) => ({ _id: g._id.toString(), name: g.name, code: g.code ?? null }));
};

export const get = async (id: string) => {
  assertObjectId(id, 'family group');
  await ensureCodes();
  const { FamilyGroup, Policy, Customer } = tenantModels();
  const group = await FamilyGroup.findOne({ _id: new Types.ObjectId(id), ...familyScope() }).select('-phoneKeys -last4Keys -emailKeys -nameKeys').lean();
  if (!group) throw ApiError.notFound('Family group not found');
  // Agents see only their own policies in a family; the others are only counted.
  const hiddenPolicies = currentAgentId() ? await Policy.countDocuments({ familyGroupId: group._id, $nor: [policyScope()] }) : 0;
  const policies = await Policy.find({ familyGroupId: group._id, ...policyScope() })
    .select('policyNumber type insurer planName premiumPaise sumInsuredPaise startDate endDate status customerId agentId insuredPersons')
    .sort({ endDate: 1 })
    .lean();
  const memberCustomers = group.members.map((m) => m.customerId).filter((c): c is Types.ObjectId => !!c);
  const [customers, agents] = await Promise.all([
    Customer.find({ _id: { $in: [...policies.map((p) => p.customerId), ...memberCustomers] } }).select('name code phone email').lean(),
    agentRefs(policies.map((p) => p.agentId)),
  ]);
  const byId = new Map(customers.map((c) => [c._id.toString(), { _id: c._id, name: c.name, code: c.code ?? null, phone: c.phone, email: c.email ?? null }]));
  const { statsOf, combined } = await portfolio(group._id, memberCustomers);
  const [withUsers] = await attachUsers([{ ...group }], ['createdBy', 'updatedBy']);
  const owner = group.ownerAgentId ? (await agentRefs([group.ownerAgentId])).get(group.ownerAgentId.toString()) : null;
  return {
    ...withUsers,
    owner: owner ? { _id: owner._id.toString(), name: owner.name } : null,
    hiddenPolicies,
    members: group.members.map((m) => ({ ...m, customer: m.customerId ? (byId.get(m.customerId.toString()) ?? null) : null, stats: m.customerId ? statsOf(m.customerId) : null })),
    combined,
    policies: policies.map((p) => ({
      ...p,
      insuredPersons: (p.insuredPersons ?? []).map((ip) => ({ name: ip.name, relationship: ip.relationship ?? null })),
      effectiveStatus: effectiveStatus(p),
      customer: byId.get(p.customerId.toString()) ?? null,
      agent: p.agentId ? (agents.get(p.agentId.toString()) ?? null) : null,
    })),
  };
};

/**
 * The group's whole portfolio: the policies linked to it and every policy its members hold (each
 * counted once, only those this user may see), per member and together.
 */
const portfolio = async (groupId: Types.ObjectId, memberIds: Types.ObjectId[]) => {
  const policies = await tenantModels()
    .Policy.find({ $and: [policyScope(), { $or: [{ familyGroupId: groupId }, { customerId: { $in: memberIds } }] }] })
    .select('customerId premiumPaise premiumFrequency type status startDate endDate')
    .lean();
  const customerIds = [...new Map(policies.map((p) => [p.customerId.toString(), p.customerId])).values()];
  const ids = new Set(policies.map((p) => p._id.toString()));
  const renewals = (await RenewalService.forCustomers(customerIds)).filter((r) => ids.has(r.policyId) && r.kind === 'renewal' && isOpen(r.stage!) && r.daysLeft >= 0);
  const figures = (own: typeof policies) => {
    const ownIds = new Set(own.map((p) => p._id.toString()));
    const due = renewals.filter((r) => ownIds.has(r.policyId));
    const active = own.filter((p) => effectiveStatus(p) === 'Active');
    return { policies: own.length, active: active.length, activePremiumPaise: active.reduce((n, p) => n + annualPremiumPaise(p), 0), upcomingRenewals: due.filter((r) => r.daysLeft <= 90).length, nextRenewal: due[0] ? { date: due[0].date, policyId: due[0].policyId, policyNumber: due[0].policyNumber } : null };
  };
  return { statsOf: (customerId: Types.ObjectId) => figures(policies.filter((p) => p.customerId.equals(customerId))), combined: { ...figures(policies), renewals } };
};

/**
 * Figures for the Family Groups page (all from stored records).
 * averageSize = all members of the groups this user can see / number of those groups, to one
 * decimal (5 members in 2 groups = 2.5). Groups with no members count as size 0; no groups = 0.
 */
export const summary = async () => {
  const { FamilyGroup, Policy } = tenantModels();
  const mine = await FamilyGroup.find(familyScope()).select('_id').lean();
  const [groups, linked, unassigned] = await Promise.all([
    FamilyGroup.aggregate<{ families: number; members: number }>([{ $match: familyScope() }, { $group: { _id: null, families: { $sum: 1 }, members: { $sum: { $size: { $ifNull: ['$members', []] } } } } }]),
    Policy.countDocuments({ ...policyScope(), familyGroupId: { $in: mine.map((g) => g._id) } }),
    Policy.countDocuments({ ...policyScope(), $or: [{ familyGroupId: null }, { familyGroupId: { $exists: false } }], status: { $ne: 'Cancelled' } }),
  ]);
  const families = groups[0]?.families ?? 0;
  const members = groups[0]?.members ?? 0;
  return { families, members, linkedPolicies: linked, policiesWithoutFamily: unassigned, averageSize: families ? Math.round((members / families) * 10) / 10 : 0 };
};

const EXPORT_GROUPS = 5000;
/** Rows for the CSV export, with the page's filters and order: one per member (a group without members gets one row). */
export const exportRows = async (q: ExportFamilyGroupsQuery) => {
  const { FamilyGroup, Policy } = tenantModels();
  const dir = q.sortDir === 'desc' ? -1 : 1;
  const order: Record<string, 1 | -1> = q.sortBy === 'createdAt' ? { createdAt: dir, _id: 1 } : { name: q.sortBy === 'name' ? dir : 1, _id: 1 };
  const found = await FamilyGroup.find(await groupFilter(q)).sort(order).collation({ locale: 'en', strength: 2, numericOrdering: true }).limit(EXPORT_GROUPS + 1).lean();
  const truncated = found.length > EXPORT_GROUPS;
  const groups = found.slice(0, EXPORT_GROUPS);
  const counts = await Policy.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { ...policyScope(), familyGroupId: { $in: groups.map((g) => g._id) } } }, { $group: { _id: '$familyGroupId', n: { $sum: 1 } } }]);
  const policyCount = new Map(counts.map((c) => [c._id.toString(), c.n]));
  if (q.sortBy === 'members') groups.sort((a, b) => dir * (a.members.length - b.members.length) || a.name.localeCompare(b.name));
  if (q.sortBy === 'policies') groups.sort((a, b) => dir * ((policyCount.get(a._id.toString()) ?? 0) - (policyCount.get(b._id.toString()) ?? 0)) || a.name.localeCompare(b.name));
  const rows: unknown[][] = [['Family', 'Primary contact', 'Primary mobile', 'Secondary mobile', 'Email', 'Policies', 'Member', 'Relationship', 'Gender', 'Date of birth', 'Member mobile', 'Member email', 'Group code']];
  for (const g of groups) {
    const head = [g.name, g.primaryContactName ?? '', g.primaryContactMobile ?? '', g.secondaryMobile ?? '', g.email ?? '', policyCount.get(g._id.toString()) ?? 0];
    if (!g.members.length) rows.push([...head, '', '', '', '', '', '', g.code ?? '']);
    for (const m of g.members) rows.push([...head, m.name, m.relationship, m.gender ?? '', indiaDay(m.dateOfBirth), m.mobile ?? '', m.email ?? '', g.code ?? '']);
  }
  return { rows, truncated };
};

/** Links policies to the group, moving them from another group if needed (each move is in the policy history). */
const linkPolicies = async (groupId: Types.ObjectId, policyIds: string[], actorId: Types.ObjectId) => {
  const { Policy, FamilyGroup } = tenantModels();
  const policies = await Policy.find({ _id: { $in: policyIds.map((p) => new Types.ObjectId(p)) }, ...policyScope() });
  if (policies.length !== new Set(policyIds).size) throw ApiError.notFound('Policy not found');
  // An agent never takes a policy out of a family they don't own.
  if (currentAgentId()) {
    const elsewhere = policies.map((p) => p.familyGroupId).filter((g): g is Types.ObjectId => !!g && !g.equals(groupId));
    if (elsewhere.length && (await FamilyGroup.countDocuments({ _id: { $in: elsewhere }, $nor: [familyScope()] }))) {
      throw ApiError.forbidden('This policy is already in a family managed by your company. Ask your company to move it.', 'POLICY_IN_OTHER_FAMILY');
    }
  }
  for (const policy of policies) {
    const previous = policy.familyGroupId ?? null;
    if (previous?.equals(groupId)) continue;
    policy.familyGroupId = groupId;
    policy.updatedBy = actorId;
    policy.history.push({ at: new Date(), by: actorId, action: 'family_group', from: previous?.toString() ?? null, to: groupId.toString() });
    await policy.save();
  }
  return policies.length;
};

export const create = async (input: FamilyGroupInput, actorId: Types.ObjectId) => {
  assertMayTypeCode(input.code);
  const members: FamilyMember[] = [];
  for (const m of input.members ?? []) {
    await checkMember(members, m);
    members.push({ _id: new Types.ObjectId(), ...memberValues(m) } as FamilyMember);
  }
  const primary = input.primaryMemberIndex !== undefined ? members[input.primaryMemberIndex] : members.find((m) => m.relationship === 'Self');
  if (input.primaryMemberIndex !== undefined && !primary) throw ApiError.badRequest('Choose the primary member from the members list.');
  if (input.policyIds?.length) {
    const found = await tenantModels().Policy.countDocuments({ _id: { $in: input.policyIds.map((p) => new Types.ObjectId(p)) }, ...policyScope() });
    if (found !== new Set(input.policyIds).size) throw ApiError.notFound('Policy not found');
  }
  await ensureFamilyIndexes();
  const { members: _members, policyIds, primaryMemberIndex: _primary, ...fields } = input;
  let group;
  try {
    group = await tenantModels().FamilyGroup.create({
      ...fields,
      primaryContactName: fields.primaryContactName || primary?.name || null,
      primaryContactMobile: fields.primaryContactMobile || primary?.mobile || null,
      primaryMemberId: primary?._id ?? null,
      nameKey: keyOf(input.name),
      members,
      ownerAgentId: newOwner(),
      createdBy: actorId,
      updatedBy: actorId,
    });
  } catch (error) {
    throw duplicateName(error);
  }
  const linked = policyIds?.length ? await linkPolicies(group._id, policyIds, actorId) : 0;
  await audit(actorId, 'created', group._id, { name: group.name, members: members.length, policiesLinked: linked });
  return get(group._id.toString());
};

export const update = async (id: string, input: Partial<Omit<FamilyGroupInput, 'members'>>, actorId: Types.ObjectId) => {
  const group = await load(id);
  if (input.code !== group.code) assertMayTypeCode(input.code);
  await ensureFamilyIndexes();
  group.set({ ...input, ...(input.name ? { nameKey: keyOf(input.name) } : {}), updatedBy: actorId });
  try {
    await group.save();
  } catch (error) {
    throw duplicateName(error);
  }
  await audit(actorId, 'updated', group._id);
  return get(id);
};

/** Unlinks the group's policies (they are kept), then deletes the group. */
export const remove = async (id: string, actorId: Types.ObjectId) => {
  const group = await load(id);
  const { Policy, FamilyGroup } = tenantModels();
  const now = new Date();
  const unlinked = await Policy.updateMany(
    { familyGroupId: group._id },
    { $set: { familyGroupId: null, updatedBy: actorId }, $push: { history: { at: now, by: actorId, action: 'family_group', from: group._id.toString(), to: null } } }
  );
  await FamilyGroup.deleteOne({ _id: group._id });
  await audit(actorId, 'deleted', group._id, { name: group.name, policiesUnlinked: unlinked.modifiedCount });
  return { policiesUnlinked: unlinked.modifiedCount };
};

export const addMember = async (id: string, input: MemberInput, actorId: Types.ObjectId) => {
  const group = await load(id);
  if (group.members.length >= 50) throw ApiError.badRequest('A family group can have at most 50 members.');
  await checkMember(group.members, input);
  group.members.push(memberValues(input) as FamilyMember);
  group.updatedBy = actorId;
  await group.save();
  await audit(actorId, 'member_added', group._id, { member: input.name });
  return get(id);
};

export const updateMember = async (id: string, memberId: string, input: MemberInput, actorId: Types.ObjectId) => {
  const group = await load(id);
  const member = group.members.find((m) => m._id.toString() === memberId);
  if (!member) throw ApiError.notFound('Member not found');
  await checkMember(group.members, input, memberId);
  Object.assign(member, memberValues(input));
  group.updatedBy = actorId;
  await group.save();
  await audit(actorId, 'member_updated', group._id, { member: input.name });
  return get(id);
};

export const removeMember = async (id: string, memberId: string, actorId: Types.ObjectId) => {
  const group = await load(id);
  const before = group.members.length;
  group.members = group.members.filter((m) => m._id.toString() !== memberId) as IFamilyGroup['members'];
  if (group.members.length === before) throw ApiError.notFound('Member not found');
  if (group.primaryMemberId?.toString() === memberId) group.primaryMemberId = null;
  group.updatedBy = actorId;
  await group.save();
  await audit(actorId, 'member_removed', group._id);
  return get(id);
};

/** Makes a member the household's primary contact (their name and mobile become the contact details). */
export const setPrimaryMember = async (id: string, memberId: string, actorId: Types.ObjectId) => {
  const group = await load(id);
  const member = group.members.find((m) => m._id.toString() === memberId);
  if (!member) throw ApiError.notFound('Member not found');
  group.primaryMemberId = member._id;
  group.primaryContactName = member.name;
  if (member.mobile) group.primaryContactMobile = member.mobile;
  group.updatedBy = actorId;
  await group.save();
  await audit(actorId, 'primary_member', group._id, { member: member.name });
  return get(id);
};

/** Links a policy to this group (moving it from another group if needed). */
export const assignPolicy = async (id: string, policyId: string, actorId: Types.ObjectId) => {
  const group = await load(id);
  assertObjectId(policyId);
  const before = await tenantModels().Policy.findOne({ _id: new Types.ObjectId(policyId), ...policyScope() }).select('familyGroupId').lean();
  if (!before) throw ApiError.notFound('Policy not found');
  if (before.familyGroupId?.equals(group._id)) return get(id);
  await linkPolicies(group._id, [policyId], actorId);
  await audit(actorId, 'policy_assigned', group._id, { policyId, from: before.familyGroupId?.toString() ?? null });
  return get(id);
};

export const removePolicy = async (id: string, policyId: string, actorId: Types.ObjectId) => {
  const group = await load(id);
  assertObjectId(policyId);
  const policy = await tenantModels().Policy.findOne({ _id: new Types.ObjectId(policyId), familyGroupId: group._id, ...policyScope() });
  if (!policy) throw ApiError.notFound('This policy is not in the group.');
  policy.familyGroupId = null;
  policy.updatedBy = actorId;
  policy.history.push({ at: new Date(), by: actorId, action: 'family_group', from: group._id.toString(), to: null });
  await policy.save();
  await audit(actorId, 'policy_removed', group._id, { policyId });
  return get(id);
};
