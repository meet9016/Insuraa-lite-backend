/**
 * A customer's group (familyGroups), managed from the customer's own page.
 *
 * - assign(): puts the customer in an existing group, or in a new one. A customer is in one group at a
 *   time here: assigning moves them out of any other group the member manages.
 * - leave(): takes them out. With movePolicies, the customer's own policies follow them in and out;
 *   other members' policies are never touched.
 * Only the customer asked for changes group: the same surname, address or mobile never groups anyone.
 * Members and policies go through FamilyGroupService, so its rules (duplicates, agents) apply.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import * as FamilyGroupService from '../familyGroups/familyGroup.service.js';
import { MemberInput } from '../familyGroups/familyGroup.validation.js';
import { policyScope } from '../policies/policyAccess.js';
import { familyScope } from './customerAccess.js';
import { accessibleCustomer } from './customerRecords.js';
import { AssignGroupInput } from './customer.validation.js';

const audit = (actorId: Types.ObjectId, action: 'joined' | 'left', customerId: Types.ObjectId, group: { name: string; code?: string | null }) =>
  AuditService.record({ actor: { kind: 'user', id: actorId.toString() }, action: `tenant.customer.group_${action}`, resourceType: 'Customer', resourceId: customerId.toString(), metadata: { tenantId: getTenantId()?.toString(), group: group.code ? `${group.name} (${group.code})` : group.name } });

const groupsOf = (customerId: Types.ObjectId) => tenantModels().FamilyGroup.find({ ...familyScope(), 'members.customerId': customerId }).select('name code members primaryMemberId').lean();

const ownPolicies = async (customerId: Types.ObjectId, groupId: Types.ObjectId | null) =>
  tenantModels().Policy.find({ ...policyScope(), customerId, ...(groupId ? { familyGroupId: groupId } : {}) }).select('_id familyGroupId').lean();

const removeFrom = async (customerId: Types.ObjectId, group: Awaited<ReturnType<typeof groupsOf>>[number], movePolicies: boolean, actorId: Types.ObjectId) => {
  const member = group.members.find((m) => m.customerId?.equals(customerId));
  if (!member) return;
  if (movePolicies) for (const p of await ownPolicies(customerId, group._id)) await FamilyGroupService.removePolicy(group._id.toString(), p._id.toString(), actorId);
  await FamilyGroupService.removeMember(group._id.toString(), member._id.toString(), actorId);
  await audit(actorId, 'left', customerId, group);
};

export const assign = async (id: string, input: AssignGroupInput, actorId: Types.ObjectId) => {
  const customer = await accessibleCustomer(id);
  const { FamilyGroup } = tenantModels();
  const current = await groupsOf(customer._id);
  const day = customer.dateOfBirth ? customer.dateOfBirth.toISOString().slice(0, 10) : null;
  const member: MemberInput = { name: customer.name, relationship: input.relationship, gender: customer.gender ?? null, dateOfBirth: customer.customerType === 'Corporate' ? null : day, mobile: customer.phone, email: customer.email ?? null, customerId: customer._id.toString() };
  let groupId: string;
  if (input.groupId) {
    const target = await FamilyGroup.findOne({ _id: new Types.ObjectId(input.groupId), ...familyScope() }).lean();
    if (!target) throw ApiError.notFound('Group not found');
    groupId = target._id.toString();
    // Joined before leaving the old one: if the group refuses the customer, nothing has changed.
    if (!target.members.some((m) => m.customerId?.equals(customer._id))) {
      // Already listed there by name, without a customer record: that member is this customer.
      const listed = target.members.find((m) => !m.customerId && m.name.trim().toLowerCase() === customer.name.trim().toLowerCase() && (!m.dateOfBirth || m.dateOfBirth.toISOString().slice(0, 10) === day));
      if (listed) await FamilyGroupService.updateMember(groupId, listed._id.toString(), { ...member, notes: listed.notes ?? null }, actorId);
      else await FamilyGroupService.addMember(groupId, member, actorId);
      await audit(actorId, 'joined', customer._id, target);
    }
  } else {
    const created = await FamilyGroupService.create({ ...input.newGroup!, members: [member], primaryMemberIndex: 0 }, actorId);
    groupId = created._id.toString();
    await audit(actorId, 'joined', customer._id, created);
  }
  for (const g of current) if (g._id.toString() !== groupId) await removeFrom(customer._id, g, input.movePolicies, actorId);
  if (input.movePolicies) for (const p of await ownPolicies(customer._id, null)) if (p.familyGroupId?.toString() !== groupId) await FamilyGroupService.assignPolicy(groupId, p._id.toString(), actorId);
  return FamilyGroupService.get(groupId);
};

export const leave = async (id: string, groupId: string, movePolicies: boolean, actorId: Types.ObjectId) => {
  const customer = await accessibleCustomer(id);
  const group = (await groupsOf(customer._id)).find((g) => g._id.toString() === groupId);
  if (!group) throw ApiError.notFound('This customer is not in that group.');
  await removeFrom(customer._id, group, movePolicies, actorId);
};
