/**
 * Team business logic for the current tenant: list members, change roles, change permission
 * overrides and remove access. People join only through invitations (InvitationService), never
 * by being added directly, and no password is ever chosen or shown by an admin.
 * Enforces the role hierarchy and the single owner; permission changes can't grant more than the
 * acting admin holds. Every change is audited.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { IUser } from '../../platform/users/user.model.js';
import { Membership } from '../../platform/memberships/membership.model.js';
import { TenantRole, TenantRoleType, hasRoleAtLeast } from '../../platform/memberships/roles.js';
import { effectivePermissions, Permission } from '../../platform/memberships/permissions.js';
import * as TenantService from '../../platform/tenants/tenant.service.js';
import * as AuditService from '../../platform/audit/audit.service.js';

export interface TeamActor {
  id: Types.ObjectId;
  role: TenantRoleType;
  permissions: readonly string[];
}

const record = (actor: TeamActor, action: string, membershipId: string, tenantId: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({ actor: { kind: 'user', id: actor.id.toString() }, action, resourceType: 'Membership', resourceId: membershipId, metadata: { tenantId: tenantId.toString(), ...metadata } });

const findMember = async (tenantId: Types.ObjectId, membershipId: string) => {
  if (!Types.ObjectId.isValid(membershipId)) throw ApiError.badRequest('Invalid member id.');
  const membership = await Membership.findOne({ _id: membershipId, tenantId });
  if (!membership || membership.status === 'disabled') throw ApiError.notFound('Team member not found.');
  return membership;
};

/**
 * Membership is a platform model (no automatic tenant filter),
 * so every query here passes tenantId explicitly.
 */
export const list = async (tenantId: Types.ObjectId) => {
  const rows = await Membership.find({ tenantId, status: { $ne: 'disabled' } })
    .populate<{ userId: IUser }>('userId', 'name email status lastLoginAt')
    .sort({ createdAt: 1 })
    .lean();
  return rows.map((m) => ({
    ...m,
    permissions: effectivePermissions(m.role, m.permissionGrants, m.permissionDenials),
  }));
};

export const changeRole = async (tenantId: Types.ObjectId, actor: TeamActor, membershipId: string, role: TenantRoleType) => {
  const membership = await findMember(tenantId, membershipId);
  if (membership.role === TenantRole.OWNER) throw ApiError.badRequest("The owner's role cannot be changed.");
  if (role === TenantRole.OWNER) throw ApiError.badRequest('Ownership transfer is not supported yet.');
  if (!hasRoleAtLeast(actor.role, role) || !hasRoleAtLeast(actor.role, membership.role)) {
    throw ApiError.forbidden('You cannot manage someone with a higher role than yours.');
  }
  const from = membership.role;
  membership.role = role;
  await membership.save();
  await record(actor, 'tenant.membership.role_changed', membershipId, tenantId, { from, to: role });
  return membership.toObject();
};

/** Sets this member's explicit grants and denials in THIS organization. */
export const updatePermissions = async (tenantId: Types.ObjectId, actor: TeamActor, membershipId: string, input: { grants: Permission[]; denials: Permission[] }) => {
  const membership = await findMember(tenantId, membershipId);
  if (membership.role === TenantRole.OWNER) throw ApiError.badRequest("The owner's permissions cannot be changed.");
  if (membership.userId.equals(actor.id)) throw ApiError.badRequest('You cannot change your own permissions.');
  if (!hasRoleAtLeast(actor.role, membership.role)) throw ApiError.forbidden('You cannot manage someone with a higher role than yours.');
  const beyond = input.grants.filter((p) => !actor.permissions.includes(p));
  if (beyond.length) throw ApiError.forbidden('You cannot grant permissions you do not have.', 'PERMISSION_ESCALATION');
  membership.permissionGrants = [...new Set(input.grants)];
  membership.permissionDenials = [...new Set(input.denials)].filter((p) => !input.grants.includes(p));
  await membership.save();
  await record(actor, 'tenant.membership.permissions_changed', membershipId, tenantId, { grants: membership.permissionGrants, denials: membership.permissionDenials });
  return { ...membership.toObject(), permissions: effectivePermissions(membership.role, membership.permissionGrants, membership.permissionDenials) };
};

/** Removes access to THIS tenant only. The user keeps their account and other memberships. */
export const remove = async (tenantId: Types.ObjectId, actor: TeamActor, membershipId: string) => {
  const membership = await findMember(tenantId, membershipId);
  if (membership.role === TenantRole.OWNER) throw ApiError.badRequest('The owner cannot be removed.');
  if (membership.userId.equals(actor.id)) throw ApiError.badRequest('You cannot remove yourself.');
  if (!hasRoleAtLeast(actor.role, membership.role)) throw ApiError.forbidden('You cannot remove someone with a higher role.');

  const wasActive = membership.status === 'active';
  membership.status = 'disabled';
  await membership.save();
  // A suspended member's seat was already given back when they were suspended.
  if (wasActive) await TenantService.releaseQuota(tenantId, 'users');
  await record(actor, 'tenant.membership.deactivated', membershipId, tenantId);
};
