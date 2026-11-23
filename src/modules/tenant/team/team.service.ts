/**
 * Team business logic for the current tenant: list members, change roles, change permission
 * overrides and remove access. People join only through invitations (InvitationService), never
 * by being added directly, and no password is ever chosen or shown by an admin.
 * Enforces the role hierarchy and the single owner; role and permission changes can't give anyone
 * more than the acting member holds. Admins keep their role's access: only Staff and Agents have
 * custom permissions, and a change of role group clears them. Every change is audited.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { IUser } from '../../platform/users/user.model.js';
import { Membership } from '../../platform/memberships/membership.model.js';
import { ASSIGNABLE_ROLES, TenantRole, TenantRoleType, hasRoleAtLeast, roleGroup } from '../../platform/memberships/roles.js';
import { PERMISSION_MODULES, ROLE_PERMISSIONS, effectivePermissions, overridesFor, Permission } from '../../platform/memberships/permissions.js';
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
export const list = async (tenantId: Types.ObjectId, withProfiles = false) => {
  const rows = await Membership.find({ tenantId, status: { $ne: 'disabled' } })
    .populate<{ userId: IUser }>('userId', 'name email status lastLoginAt')
    .sort({ createdAt: 1 })
    .lean();
  const profiles = withProfiles ? await tenantModels().StaffProfile.find({ userId: { $in: rows.map((m) => m.userId._id) } }).lean() : [];
  const byUser = new Map(profiles.map((p) => [p.userId.toString(), p]));
  return rows.map((m) => ({
    ...m,
    permissions: effectivePermissions(m.role, m.permissionGrants, m.permissionDenials),
    profile: byUser.get(m.userId._id.toString()) ?? null,
  }));
};

/** What the Staff and Team page offers: the roles, the modules and a new Staff member's defaults. */
export const permissionCatalog = () => ({ roles: ASSIGNABLE_ROLES, modules: PERMISSION_MODULES, staffDefaults: ROLE_PERMISSIONS.staff });

/** Nobody can hand out access they don't hold themselves. */
const assertWithinActor = (actor: TeamActor, gained: readonly Permission[]) => {
  if (gained.some((p) => !actor.permissions.includes(p))) throw ApiError.forbidden('You cannot grant permissions you do not have.', 'PERMISSION_ESCALATION');
};

export const changeRole = async (tenantId: Types.ObjectId, actor: TeamActor, membershipId: string, role: TenantRoleType) => {
  const membership = await findMember(tenantId, membershipId);
  if (membership.role === TenantRole.OWNER) throw ApiError.badRequest("The owner's role cannot be changed.");
  if (role === TenantRole.OWNER) throw ApiError.badRequest('Ownership transfer is not supported yet.');
  if (!hasRoleAtLeast(actor.role, role) || !hasRoleAtLeast(actor.role, membership.role)) {
    throw ApiError.forbidden('You cannot manage someone with a higher role than yours.');
  }
  const current = effectivePermissions(membership.role, membership.permissionGrants, membership.permissionDenials);
  assertWithinActor(actor, ROLE_PERMISSIONS[role].filter((p) => !current.includes(p)));
  const from = membership.role;
  if (roleGroup(from) !== roleGroup(role)) {
    membership.permissionGrants = [];
    membership.permissionDenials = [];
  }
  membership.role = role;
  await membership.save();
  await record(actor, 'tenant.membership.role_changed', membershipId, tenantId, { from, to: role });
  return membership.toObject();
};

/** Sets this member's explicit grants and denials in THIS organization. */
export const updatePermissions = async (tenantId: Types.ObjectId, actor: TeamActor, membershipId: string, input: { permissions?: Permission[]; grants: Permission[]; denials: Permission[] }) => {
  const membership = await findMember(tenantId, membershipId);
  if (membership.role === TenantRole.OWNER) throw ApiError.badRequest("The owner's permissions cannot be changed.");
  if (membership.userId.equals(actor.id)) throw ApiError.badRequest('You cannot change your own permissions.');
  if (!hasRoleAtLeast(actor.role, membership.role)) throw ApiError.forbidden('You cannot manage someone with a higher role than yours.');
  if (roleGroup(membership.role) === 'admin') throw ApiError.badRequest('Admins have full access. Change their role to Staff to limit it.');
  const { grants, denials } = input.permissions ? overridesFor(membership.role, input.permissions) : input;
  const nextGrants = [...new Set(grants)];
  const nextDenials = [...new Set(denials)].filter((p) => !nextGrants.includes(p));
  const current = effectivePermissions(membership.role, membership.permissionGrants, membership.permissionDenials);
  assertWithinActor(actor, effectivePermissions(membership.role, nextGrants, nextDenials).filter((p) => !current.includes(p)));
  membership.permissionGrants = nextGrants;
  membership.permissionDenials = nextDenials;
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
