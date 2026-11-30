/**
 * Invitation model (platform collection `invitations`): an offer for one email address to join
 * one organization with one role. Nothing is granted until the invitee accepts.
 *
 * - Only the SHA-256 hash of the one-time token is stored; the token itself is only in the email.
 * - Expires 7 days after it was (re)sent. A pending invitation past expiresAt counts as EXPIRED.
 * - At most one PENDING invitation per (tenant, email) (partial unique index).
 * - toJSON/toObject never include the token hash.
 * Written through invitation.service.ts.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { TENANT_ROLES, TenantRoleType } from '../memberships/roles.js';
import { PERMISSIONS, Permission } from '../memberships/permissions.js';

export const INVITATION_STATUSES = ['PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'REVOKED'] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface IInvitation {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  email: string;
  role: TenantRoleType;
  invitedBy: Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  status: InvitationStatus;
  acceptedAt?: Date | null;
  declinedAt?: Date | null;
  revokedAt?: Date | null;
  acceptedUserId?: Types.ObjectId | null;
  /** Login for an Agent Master record (agent id); the new membership gets it as agentRef. */
  agentRef?: Types.ObjectId | null;
  /** Staff: what the Admin chose when inviting; copied to the membership on acceptance. */
  permissionGrants?: Permission[];
  permissionDenials?: Permission[];
  /** QUEUED until the email worker reports SENT or FAILED (matched by emailJobId). */
  emailStatus: 'QUEUED' | 'SENT' | 'FAILED' | 'SKIPPED';
  /** The email job of the latest send; older jobs can't overwrite emailStatus. */
  emailJobId?: Types.ObjectId | null;
  sendCount: number;
  lastSentAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const hideToken = (_doc: unknown, ret: Record<string, unknown>) => {
  delete ret.tokenHash;
  delete ret.__v;
  return ret;
};

const invitationSchema = new Schema<IInvitation>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, immutable: true },
    email: { type: String, required: true, lowercase: true, trim: true, immutable: true, match: /^\S+@\S+\.\S+$/ },
    role: { type: String, enum: TENANT_ROLES, required: true, immutable: true },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    status: { type: String, enum: INVITATION_STATUSES, default: 'PENDING' },
    acceptedAt: { type: Date, default: null },
    declinedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    acceptedUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    agentRef: { type: Schema.Types.ObjectId, default: null, immutable: true },
    permissionGrants: { type: [{ type: String, enum: PERMISSIONS }], default: [] },
    permissionDenials: { type: [{ type: String, enum: PERMISSIONS }], default: [] },
    emailStatus: { type: String, enum: ['QUEUED', 'SENT', 'FAILED', 'SKIPPED'], default: 'SKIPPED' },
    emailJobId: { type: Schema.Types.ObjectId, default: null },
    sendCount: { type: Number, default: 0, min: 0 },
    lastSentAt: { type: Date, default: null },
  },
  { timestamps: true, strict: 'throw', toJSON: { transform: hideToken }, toObject: { transform: hideToken } }
);

invitationSchema.index({ tokenHash: 1 }, { unique: true });
// One pending invitation per organization and email.
invitationSchema.index({ tenantId: 1, email: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' } });
// Team page: invitations of this organization, newest first.
invitationSchema.index({ tenantId: 1, createdAt: -1 });

export const Invitation: Model<IInvitation> = model<IInvitation>('Invitation', invitationSchema);
