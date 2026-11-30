/**
 * Invitation workflow: create, list, resend, revoke (organization admins or Super Admin),
 * preview, accept and decline (the invitee, using the one-time token from the email).
 *
 * Privacy and consent rules:
 * - The inviter gets the same response whether or not the email already has an Insuraa account,
 *   and never sees another organization's data about that person.
 * - No membership exists until the invitee accepts. Existing users prove it's them with their
 *   password; new users choose their own password. No temporary or admin-chosen passwords.
 * - Acceptance is one transaction: the invitation is claimed with a compare-and-set
 *   (PENDING -> ACCEPTED), so two parallel accepts can't both succeed, and everything rolls back
 *   if the organization is suspended, the person is already a member, or the user limit is reached.
 * - An invitation never changes the role of an existing active membership.
 * - An agent invitation can carry agentRef (an Agent Master record made before the agent had a
 *   login): the membership created on acceptance keeps it, so the policies, follow-ups and
 *   commissions already recorded for that agent are theirs at once. One login per record.
 */
import crypto from 'node:crypto';
import { ClientSession, Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { withTransaction } from '../../../core/db/transaction.js';
import { User, IUser } from '../users/user.model.js';
import { Membership } from '../memberships/membership.model.js';
import { TenantRole, TenantRoleType, hasRoleAtLeast } from '../memberships/roles.js';
import { Permission, ROLE_PERMISSIONS, overridesFor } from '../memberships/permissions.js';
import { Tenant, ITenant } from '../tenants/tenant.model.js';
import * as TenantService from '../tenants/tenant.service.js';
import { ACCESS_STATES, NOT_READY_STATES } from '../tenants/tenantLifecycle.js';
import { currentState } from '../tenants/tenantLifecycle.service.js';
import * as AuditService from '../audit/audit.service.js';
import { IAuditLog } from '../audit/auditLog.model.js';
import * as EmailService from '../email/email.service.js';
import { emailDate } from '../email/email.config.js';
import { Invitation, IInvitation, INVITATION_TTL_MS } from './invitation.model.js';
import { isPlatformAccount } from '../staff/platformRoles.js';

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
/** Invitations are sent and accepted only while the company is usable or still being prepared. */
const acceptsMembers = (tenant: ITenant) => [...ACCESS_STATES, ...NOT_READY_STATES].includes(currentState(tenant));

export const invitationLink = (token: string) => `${env.CLIENT_URL.replace(/\/+$/, '')}/invite?token=${encodeURIComponent(token)}`;

/** Safe shape for API responses: no token hash, effective status (expired shown as EXPIRED). */
export const toPublicInvitation = (inv: IInvitation) => ({
  id: inv._id.toString(),
  email: inv.email,
  role: inv.role,
  status: inv.status === 'PENDING' && inv.expiresAt.getTime() < Date.now() ? 'EXPIRED' : inv.status,
  expiresAt: inv.expiresAt,
  emailStatus: inv.emailStatus,
  sendCount: inv.sendCount,
  createdAt: inv.createdAt,
  acceptedAt: inv.acceptedAt ?? null,
});

const invalidToken = () => ApiError.badRequest('This invitation link is invalid or has expired.');

export interface Inviter {
  userId: Types.ObjectId;
  /** Tenant role of the inviter; null for a Super Admin. */
  role: TenantRoleType | null;
  name: string;
  actorKind: IAuditLog['actor']['kind'];
  /** Team page: the inviter's permissions, so an invitation can't give more than they hold. */
  permissions?: readonly string[];
}

export type AcceptInput = { token: string } & (
  | { mode: 'existing'; email: string; password: string }
  | { mode: 'new'; name: string; password: string; phone?: string }
);

/**
 * Emails the invitation. The job id and QUEUED are stored first; the final SENT/FAILED is written
 * by send() (queue disabled) or by the delivery listener below, never by a later document save.
 */
const sendEmail = async (inv: IInvitation, token: string, tenant: ITenant, inviterName: string, reminder = false): Promise<IInvitation['emailStatus']> => {
  const jobId = EmailService.newJobId();
  await Invitation.updateOne({ _id: inv._id }, { $set: { emailJobId: jobId, emailStatus: 'QUEUED' } });
  const result = await EmailService.send({
    jobId,
    template: reminder ? 'invitation_reminder' : 'invitation',
    to: inv.email,
    data: {
      inviterName,
      organizationName: tenant.name,
      role: inv.role,
      expiresOn: emailDate(inv.expiresAt),
      link: invitationLink(token),
    },
    related: { type: 'Invitation', id: inv._id.toString() },
    tenantId: tenant._id,
  });
  const status = EmailService.deliveryStatusOf(result);
  if (status !== 'QUEUED') await Invitation.updateOne({ _id: inv._id, emailJobId: jobId }, { $set: { emailStatus: status } });
  return status;
};

EmailService.onDeliveryResult('Invitation', async ({ relatedId, jobId, status }) => {
  if (relatedId && Types.ObjectId.isValid(relatedId)) await Invitation.updateOne({ _id: relatedId, emailJobId: new Types.ObjectId(jobId) }, { $set: { emailStatus: status } });
});

/** Creates and emails an invitation. Same response whether or not the email has an account. */
export const create = async (tenantId: Types.ObjectId, inviter: Inviter, input: { email: string; role: TenantRoleType; agentRef?: Types.ObjectId | null; permissions?: Permission[] }) => {
  const email = input.email.toLowerCase().trim();
  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant) throw ApiError.notFound('Organization not found.');
  if (!acceptsMembers(tenant)) throw ApiError.forbidden('This organization is not active.', 'TENANT_INACTIVE');
  if (input.role === TenantRole.OWNER) {
    // Owners are invited only when a Super Admin creates the organization.
    if (inviter.role !== null) throw ApiError.badRequest('Ownership cannot be granted by invitation.');
  } else if (inviter.role !== null && !hasRoleAtLeast(inviter.role, input.role)) {
    throw ApiError.forbidden('You cannot invite someone with a higher role than your own.');
  }
  const offered = input.permissions ?? ROLE_PERMISSIONS[input.role];
  if (inviter.permissions && offered.some((p) => !inviter.permissions!.includes(p))) {
    throw ApiError.forbidden('You cannot grant permissions you do not have.', 'PERMISSION_ESCALATION');
  }
  const overrides = input.permissions ? overridesFor(input.role, input.permissions) : { grants: [], denials: [] };

  // Only facts about THIS organization are revealed: already a member / already invited.
  const user = await User.findOne({ email }).select('_id isSuperAdmin platformRole').lean();
  if (isPlatformAccount(user)) throw ApiError.badRequest('This email cannot be invited.');
  if (input.agentRef && input.role !== TenantRole.AGENT) throw ApiError.badRequest('Only agents can be linked to an agent record.');
  if (input.agentRef && (await Membership.exists({ tenantId, agentRef: input.agentRef }))) throw ApiError.conflict('This agent already has a login.', 'ALREADY_MEMBER');
  if (user && (await Membership.exists({ userId: user._id, tenantId, status: 'active' }))) {
    throw ApiError.conflict('This person is already a member of your organization.', 'ALREADY_MEMBER');
  }
  await Invitation.updateMany({ tenantId, email, status: 'PENDING', expiresAt: { $lt: new Date() } }, { $set: { status: 'EXPIRED' } });

  const token = newToken();
  let invitation;
  try {
    invitation = await Invitation.create({
      tenantId,
      email,
      role: input.role,
      agentRef: input.agentRef ?? null,
      permissionGrants: overrides.grants,
      permissionDenials: overrides.denials,
      invitedBy: inviter.userId,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
      sendCount: 1,
      lastSentAt: new Date(),
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw ApiError.conflict('An invitation is already pending for this email.', 'ALREADY_INVITED');
    throw error;
  }
  const emailStatus = await sendEmail(invitation.toObject({ transform: false }) as IInvitation, token, tenant, inviter.name);
  await AuditService.record({
    actor: { kind: inviter.actorKind, id: inviter.userId.toString() },
    action: 'tenant.invitation.created',
    resourceType: 'Invitation',
    resourceId: invitation._id.toString(),
    metadata: { tenantId: tenantId.toString(), role: input.role, emailStatus },
  });
  return toPublicInvitation({ ...(invitation.toObject({ transform: false }) as IInvitation), emailStatus });
};

export const list = async (tenantId: Types.ObjectId) => {
  const rows = await Invitation.find({ tenantId }).sort({ createdAt: -1 }).limit(200).lean();
  return rows.map((r) => toPublicInvitation(r as IInvitation));
};

/** New token + new 7-day expiry, and the email again. Also the retry path for failed emails. */
export const resend = async (tenantId: Types.ObjectId, invitationId: string, inviter: Inviter) => {
  if (!Types.ObjectId.isValid(invitationId)) throw ApiError.badRequest('Invalid invitation id.');
  const invitation = await Invitation.findOne({ _id: invitationId, tenantId });
  if (!invitation || !['PENDING', 'EXPIRED'].includes(invitation.status)) throw ApiError.notFound('Invitation not found or already answered.');
  const tenant = await Tenant.findById(tenantId).lean();
  if (!tenant || !acceptsMembers(tenant)) throw ApiError.forbidden('This organization is not active.', 'TENANT_INACTIVE');
  if (invitation.status === 'EXPIRED' && (await Invitation.exists({ tenantId, email: invitation.email, status: 'PENDING', _id: { $ne: invitation._id } }))) {
    throw ApiError.conflict('An invitation is already pending for this email.', 'ALREADY_INVITED');
  }
  const token = newToken();
  invitation.tokenHash = hashToken(token);
  invitation.status = 'PENDING';
  invitation.expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  invitation.sendCount += 1;
  invitation.lastSentAt = new Date();
  await invitation.save();
  const emailStatus = await sendEmail(invitation.toObject({ transform: false }) as IInvitation, token, tenant, inviter.name, true);
  await AuditService.record({
    actor: { kind: inviter.actorKind, id: inviter.userId.toString() },
    action: 'tenant.invitation.resent',
    resourceType: 'Invitation',
    resourceId: invitation._id.toString(),
    metadata: { tenantId: tenantId.toString(), emailStatus },
  });
  return toPublicInvitation({ ...(invitation.toObject({ transform: false }) as IInvitation), emailStatus });
};

export const revoke = async (tenantId: Types.ObjectId, invitationId: string, actor: { userId: Types.ObjectId; actorKind: IAuditLog['actor']['kind'] }) => {
  if (!Types.ObjectId.isValid(invitationId)) throw ApiError.badRequest('Invalid invitation id.');
  const updated = await Invitation.findOneAndUpdate(
    { _id: invitationId, tenantId, status: 'PENDING' },
    { $set: { status: 'REVOKED', revokedAt: new Date() } },
    { returnDocument: 'after' }
  ).lean();
  if (!updated) throw ApiError.notFound('Invitation not found or already answered.');
  await AuditService.record({
    actor: { kind: actor.actorKind, id: actor.userId.toString() },
    action: 'tenant.invitation.revoked',
    resourceType: 'Invitation',
    resourceId: invitationId,
    metadata: { tenantId: tenantId.toString() },
  });
  return toPublicInvitation(updated as IInvitation);
};

const findValid = async (token: unknown) => {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw invalidToken();
  const invitation = await Invitation.findOne({ tokenHash: hashToken(token) }).lean();
  if (!invitation || invitation.status !== 'PENDING' || invitation.expiresAt.getTime() < Date.now()) throw invalidToken();
  return invitation;
};

/** What the invitee sees before answering. Only the invitee holds the token. */
export const preview = async (token: string) => {
  const invitation = await findValid(token);
  const [tenant, inviter, account] = await Promise.all([
    Tenant.findById(invitation.tenantId).select('name status').lean(),
    User.findById(invitation.invitedBy).select('name').lean(),
    User.exists({ email: invitation.email }),
  ]);
  if (!tenant || !acceptsMembers(tenant)) throw invalidToken();
  return {
    organizationName: tenant.name,
    role: invitation.role,
    email: invitation.email,
    invitedBy: inviter?.name ?? 'Insuraa',
    expiresAt: invitation.expiresAt,
    next: account ? 'sign_in' : 'create_account',
  };
};

/** Accepts the invitation and returns the user and the organization they joined. */
export const accept = async (input: AcceptInput): Promise<{ user: IUser; tenantId: string; created: boolean }> => {
  if (typeof input.token !== 'string' || input.token.length < 20) throw invalidToken();
  const tokenHash = hashToken(input.token);

  const result = await withTransaction(async (session: ClientSession) => {
    const now = new Date();
    const invitation = await Invitation.findOneAndUpdate(
      { tokenHash, status: 'PENDING', expiresAt: { $gt: now } },
      { $set: { status: 'ACCEPTED', acceptedAt: now } },
      { returnDocument: 'after', session }
    );
    if (!invitation) throw invalidToken();

    const tenant = await Tenant.findById(invitation.tenantId).session(session);
    if (!tenant || !acceptsMembers(tenant.toObject() as ITenant)) {
      throw ApiError.forbidden('This organization is not accepting new members right now.', 'TENANT_INACTIVE');
    }

    let user = await User.findOne({ email: invitation.email }).select('+password').session(session);
    let created = false;
    if (input.mode === 'existing') {
      // Same message for every mismatch so the token can't be used to probe passwords or emails.
      if (!user || user.email !== input.email.toLowerCase().trim() || !(await user.comparePassword(input.password))) {
        throw ApiError.unauthorized('Email or password is incorrect.');
      }
      if (user.status !== 'active') throw ApiError.forbidden('Your account has been blocked.', 'USER_BLOCKED');
    } else {
      if (user) throw ApiError.conflict('This email already has an account. Sign in to accept the invitation.', 'ACCOUNT_EXISTS');
      [user] = await User.create([{ name: input.name, email: invitation.email, phone: input.phone, password: input.password, mustChangePassword: false }], { session });
      created = true;
    }
    if (isPlatformAccount(user)) throw ApiError.badRequest('This account cannot join an organization.');

    const existing = await Membership.findOne({ userId: user._id, tenantId: tenant._id }).session(session);
    if (existing && existing.status === 'active') {
      // Never change an existing member's role through an invitation.
      throw ApiError.conflict('You are already a member of this organization.', 'ALREADY_MEMBER');
    }
    if (invitation.agentRef && (await Membership.exists({ tenantId: tenant._id, agentRef: invitation.agentRef }).session(session))) {
      throw ApiError.conflict('This agent already has a login.', 'ALREADY_MEMBER');
    }
    await TenantService.consumeQuota(tenant._id, 'users', 1, session);
    if (existing) {
      existing.status = 'active';
      existing.role = invitation.role;
      // A returning member gets what this invitation offers, not their old overrides.
      existing.permissionGrants = [...(invitation.permissionGrants ?? [])];
      existing.permissionDenials = [...(invitation.permissionDenials ?? [])];
      existing.invitedBy = invitation.invitedBy;
      existing.joinedAt = now;
      if (invitation.agentRef) existing.agentRef = invitation.agentRef;
      await existing.save({ session });
    } else {
      await Membership.create([{ userId: user._id, tenantId: tenant._id, role: invitation.role, status: 'active', invitedBy: invitation.invitedBy, joinedAt: now, agentRef: invitation.agentRef ?? null, permissionGrants: [...(invitation.permissionGrants ?? [])], permissionDenials: [...(invitation.permissionDenials ?? [])] }], { session });
    }
    if (invitation.role === TenantRole.OWNER) {
      if (tenant.ownerUserId && !tenant.ownerUserId.equals(user._id)) throw ApiError.conflict('This organization already has an owner.');
      tenant.ownerUserId = user._id;
      // Targeted update, not tenant.save(): a client created before the lifecycle existed has no
      // lifecycle.state yet, and a full save would fail validation (TenantLifecycleService stores it on its first move).
      await Tenant.updateOne({ _id: tenant._id }, { $set: { ownerUserId: user._id } }, { session });
    }
    invitation.acceptedUserId = user._id;
    await invitation.save({ session });
    return { user, tenantId: tenant._id.toString(), created, invitationId: invitation._id.toString() };
  });

  await AuditService.record({
    actor: { kind: 'user', id: result.user._id.toString() },
    action: 'tenant.invitation.accepted',
    resourceType: 'Invitation',
    resourceId: result.invitationId,
    metadata: { tenantId: result.tenantId, newAccount: result.created },
  });
  return { user: result.user, tenantId: result.tenantId, created: result.created };
};

export const decline = async (token: string) => {
  const invitation = await findValid(token);
  const updated = await Invitation.findOneAndUpdate(
    { _id: invitation._id, status: 'PENDING' },
    { $set: { status: 'DECLINED', declinedAt: new Date() } },
    { returnDocument: 'after' }
  ).lean();
  if (!updated) throw invalidToken();
  await AuditService.record({
    actor: { kind: 'system', id: 'invitee' },
    action: 'tenant.invitation.declined',
    resourceType: 'Invitation',
    resourceId: invitation._id.toString(),
    metadata: { tenantId: invitation.tenantId.toString() },
  });
};
