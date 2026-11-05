/**
 * PortalLink (tenant business data): a private link that lets ONE customer see their own policies,
 * opened with a PIN.
 *
 * - The link token is never stored: only its SHA-256 hash (tokenHash) and its last characters
 *   (tokenHint, to recognise it). The full link and the PIN are shown once, when the link is created
 *   or regenerated; a lost link or PIN is replaced by regenerating (the old link stops working).
 * - The PIN is stored as a bcrypt hash. Five wrong PINs lock the link for 15 minutes.
 * - status: active | revoked. One active link per customer (creating a new one revokes the old).
 * Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export interface IPortalLink {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  customerId: Types.ObjectId;
  tokenHash: string;
  tokenHint: string;
  pinHash: string;
  status: 'active' | 'revoked';
  createdBy: Types.ObjectId;
  revokedAt?: Date | null;
  revokedBy?: Types.ObjectId | null;
  lastAccessAt?: Date | null;
  accessCount: number;
  failedAttempts: number;
  lockedUntil?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const portalLinkSchema = new Schema<IPortalLink>(
  {
    customerId: { type: Schema.Types.ObjectId, required: true },
    tokenHash: { type: String, required: true },
    tokenHint: { type: String, required: true },
    pinHash: { type: String, required: true, select: false },
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: Schema.Types.ObjectId, default: null },
    lastAccessAt: { type: Date, default: null },
    accessCount: { type: Number, default: 0 },
    failedAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      versionKey: false,
      transform: (_d, ret: Record<string, unknown>) => {
        delete ret.tokenHash;
        delete ret.pinHash;
        return ret;
      },
    },
  }
);
portalLinkSchema.plugin(tenantScopePlugin);
portalLinkSchema.index({ tenantId: 1, tokenHash: 1 }, { unique: true });
portalLinkSchema.index({ tenantId: 1, customerId: 1, status: 1 });
