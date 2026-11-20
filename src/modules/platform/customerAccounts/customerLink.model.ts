/**
 * CustomerLink model (platform collection `customerlinks`): "customer account A is customer C of
 * agency T". Works like Membership does for staff, but points to the agency's own Customer record
 * (tenant database) instead of granting a role.
 *
 * - Created only when an invitation is accepted (customerInvitation.service.ts), never by matching a
 *   phone number or email.
 * - At most one ACTIVE link per (account, agency) and per (agency, customer record).
 * - The agency's availability (trial over, suspended, ...) is NOT stored here: customerContext checks
 *   the agency on every request, so one blocked agency never affects the account's other links.
 * - status: active | revoked. A revoked link is kept for the record (who, when, why).
 * Not tenant-scoped by the plugin (platform data): services always filter by tenantId explicitly.
 */
import { Schema, model, Types, Model } from 'mongoose';

export const LINK_REVOKE_REASONS = ['STAFF_REVOKED', 'CUSTOMER_UNLINKED', 'CUSTOMER_DELETED', 'CUSTOMER_MERGED', 'TENANT_DELETED', 'ACCOUNT_DELETED'] as const;
export type LinkRevokeReason = (typeof LINK_REVOKE_REASONS)[number];

export interface LinkActor {
  kind: 'staff' | 'customer' | 'system';
  id?: Types.ObjectId | null;
}

export interface ICustomerLink {
  _id: Types.ObjectId;
  accountId: Types.ObjectId;
  tenantId: Types.ObjectId;
  customerId: Types.ObjectId;
  status: 'active' | 'revoked';
  invitationId?: Types.ObjectId | null;
  linkedAt: Date;
  revokedAt?: Date | null;
  revokedBy?: LinkActor | null;
  revokedReason?: LinkRevokeReason | null;
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const actorSchema = new Schema<LinkActor>({ kind: { type: String, enum: ['staff', 'customer', 'system'], required: true }, id: { type: Schema.Types.ObjectId, default: null } }, { _id: false });

const customerLinkSchema = new Schema<ICustomerLink>(
  {
    accountId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    tenantId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    customerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    invitationId: { type: Schema.Types.ObjectId, default: null },
    linkedAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: actorSchema, default: null },
    revokedReason: { type: String, enum: [...LINK_REVOKE_REASONS, null], default: null },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

customerLinkSchema.index({ accountId: 1, tenantId: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
customerLinkSchema.index({ tenantId: 1, customerId: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
customerLinkSchema.index({ accountId: 1, status: 1 });
customerLinkSchema.index({ tenantId: 1, status: 1 });

export const CustomerLink: Model<ICustomerLink> = model<ICustomerLink>('CustomerLink', customerLinkSchema);
