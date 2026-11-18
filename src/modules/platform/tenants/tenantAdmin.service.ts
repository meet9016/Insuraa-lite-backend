/**
 * Super Admin management of one client's people: members (list, deactivate, reactivate) and
 * invitations (list, resend, revoke). Reactivation re-checks the plan's user limit. Every change
 * is audited with the Super Admin as actor. The client's own admins use the team module instead.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { Membership } from '../memberships/membership.model.js';
import { effectivePermissions } from '../memberships/permissions.js';
import { IUser } from '../users/user.model.js';
import * as AuditService from '../audit/audit.service.js';
import * as InvitationService from '../invitations/invitation.service.js';
import { tenantConnections } from '../../../core/db/tenantConnections.js';
import { Tenant } from './tenant.model.js';
import * as TenantService from './tenant.service.js';

const assertTenant = async (tenantId: string) => {
  if (!Types.ObjectId.isValid(tenantId)) throw ApiError.badRequest('Invalid client id.');
  const tenant = await Tenant.findById(tenantId).select('_id name').lean();
  if (!tenant) throw ApiError.notFound('Client not found.');
  return tenant;
};

export const members = async (tenantId: string) => {
  await assertTenant(tenantId);
  const rows = await Membership.find({ tenantId }).populate<{ userId: IUser }>('userId', 'name email status lastLoginAt').sort({ createdAt: 1 }).lean();
  return rows.map((m) => ({
    id: m._id.toString(),
    user: m.userId ? { id: m.userId._id.toString(), name: m.userId.name, email: m.userId.email, status: m.userId.status, lastLoginAt: m.userId.lastLoginAt ?? null } : null,
    role: m.role,
    status: m.status,
    joinedAt: m.joinedAt ?? null,
    // This user's sign-in / activity in THIS client (tenantActivity.service.ts; null before tracking).
    lastLoginAt: m.lastLoginAt ?? null,
    lastActiveAt: m.lastActiveAt ?? null,
    permissions: effectivePermissions(m.role, m.permissionGrants, m.permissionDenials),
  }));
};

export const setMembershipStatus = async (tenantId: string, membershipId: string, status: 'active' | 'disabled', actorId: string) => {
  await assertTenant(tenantId);
  if (!Types.ObjectId.isValid(membershipId)) throw ApiError.badRequest('Invalid membership id.');
  const membership = await Membership.findOne({ _id: membershipId, tenantId });
  if (!membership) throw ApiError.notFound('Membership not found.');
  if (membership.role === 'owner' && status === 'disabled') throw ApiError.badRequest('The owner cannot be deactivated.');
  if (membership.status === status) return { id: membershipId, status };
  if (status === 'active') await TenantService.consumeQuota(new Types.ObjectId(tenantId), 'users');
  const from = membership.status;
  membership.status = status;
  await membership.save();
  // A suspended member's seat was already given back when they were suspended.
  if (status === 'disabled' && from === 'active') await TenantService.releaseQuota(new Types.ObjectId(tenantId), 'users');
  await AuditService.record({
    actor: { kind: 'user', id: actorId },
    action: status === 'active' ? 'platform.membership.reactivated' : 'platform.membership.deactivated',
    resourceType: 'Membership',
    resourceId: membershipId,
    metadata: { tenantId, from, to: status },
  });
  return { id: membershipId, status };
};

export const invitations = async (tenantId: string) => {
  const tenant = await assertTenant(tenantId);
  return InvitationService.list(tenant._id);
};

export const resendInvitation = async (tenantId: string, invitationId: string, actor: { id: string; name: string }) => {
  const tenant = await assertTenant(tenantId);
  return InvitationService.resend(tenant._id, invitationId, { userId: new Types.ObjectId(actor.id), role: null, name: actor.name, actorKind: 'user' });
};

export const revokeInvitation = async (tenantId: string, invitationId: string, actorId: string) => {
  const tenant = await assertTenant(tenantId);
  return InvitationService.revoke(tenant._id, invitationId, { userId: new Types.ObjectId(actorId), actorKind: 'user' });
};

/** Closes any cached database connection of a client (e.g. after suspension). */
export const disconnect = async (tenantId: string) => {
  await assertTenant(tenantId);
  await tenantConnections.evict(tenantId);
};
