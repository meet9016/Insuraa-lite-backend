/**
 * CustomerInvitation model (platform collection `customerinvitations`): an agency's offer to ONE of its
 * customers (tenant Customer record) to use the Insuraa Customer app. The only way a CustomerLink is
 * created.
 *
 * - Bound at creation to (tenantId, customerId, channel, destination); the destination is copied from
 *   the Customer record's full (unmasked) email and can't be changed by the invitee.
 * - The invitee proves control of the destination with a 6-digit OTP sent there.
 * - Credentials are stored only as hashes: tokenHash (SHA-256 of the link token), codeHash (SHA-256
 *   of the normalized 10-character invitation code), otpHash (HMAC keyed per invitation).
 * - OTP: 10 minutes; at most 5 wrong entries (then the invitation is EXPIRED); a new code at most
 *   every 60 seconds and 5 codes per invitation.
 * - One PENDING invitation per customer record: creating a new one revokes the previous one.
 * - status: PENDING | ACCEPTED | EXPIRED | REVOKED (a PENDING one past expiresAt counts as EXPIRED).
 * toJSON never includes the hashes. Written through customerInvitation.service.ts.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { CUSTOMER_LANGUAGES, CustomerLanguage } from './customerAccount.model.js';

export const CUSTOMER_INVITATION_STATUSES = ['PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED'] as const;
export type CustomerInvitationStatus = (typeof CUSTOMER_INVITATION_STATUSES)[number];
export const CUSTOMER_INVITATION_CHANNELS = ['email'] as const;

export interface ICustomerInvitation {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  customerId: Types.ObjectId;
  channel: (typeof CUSTOMER_INVITATION_CHANNELS)[number];
  destination: string;
  destinationHint: string;
  language: CustomerLanguage;
  tokenHash: string;
  codeHash: string;
  otpHash?: string | null;
  otpExpiresAt?: Date | null;
  otpAttempts: number;
  otpSentCount: number;
  otpLastSentAt?: Date | null;
  status: CustomerInvitationStatus;
  expiresAt: Date;
  invitedBy: Types.ObjectId;
  /** QUEUED until the email worker reports SENT or FAILED (matched by deliveryJobId). */
  deliveryStatus: 'QUEUED' | 'SENT' | 'FAILED' | 'SKIPPED';
  deliveryJobId?: Types.ObjectId | null;
  acceptedAccountId?: Types.ObjectId | null;
  acceptedAt?: Date | null;
  revokedAt?: Date | null;
  revokedBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const hideSecrets = (_doc: unknown, ret: Record<string, unknown>) => {
  delete ret.tokenHash;
  delete ret.codeHash;
  delete ret.otpHash;
  delete ret.destination;
  delete ret.__v;
  return ret;
};

const customerInvitationSchema = new Schema<ICustomerInvitation>(
  {
    tenantId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    customerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    channel: { type: String, enum: CUSTOMER_INVITATION_CHANNELS, required: true, immutable: true },
    destination: { type: String, required: true, lowercase: true, trim: true, immutable: true },
    destinationHint: { type: String, required: true },
    language: { type: String, enum: CUSTOMER_LANGUAGES, default: 'en' },
    tokenHash: { type: String, required: true, select: false },
    codeHash: { type: String, required: true, select: false },
    otpHash: { type: String, default: null, select: false },
    otpExpiresAt: { type: Date, default: null },
    otpAttempts: { type: Number, default: 0 },
    otpSentCount: { type: Number, default: 0 },
    otpLastSentAt: { type: Date, default: null },
    status: { type: String, enum: CUSTOMER_INVITATION_STATUSES, default: 'PENDING' },
    expiresAt: { type: Date, required: true },
    invitedBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    deliveryStatus: { type: String, enum: ['QUEUED', 'SENT', 'FAILED', 'SKIPPED'], default: 'SENT' },
    deliveryJobId: { type: Schema.Types.ObjectId, default: null },
    acceptedAccountId: { type: Schema.Types.ObjectId, default: null },
    acceptedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, toJSON: { transform: hideSecrets }, toObject: { transform: hideSecrets } }
);

customerInvitationSchema.index({ tokenHash: 1 }, { unique: true });
customerInvitationSchema.index({ codeHash: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' } });
customerInvitationSchema.index({ tenantId: 1, customerId: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' } });
customerInvitationSchema.index({ tenantId: 1, customerId: 1, createdAt: -1 });

export const CustomerInvitation: Model<ICustomerInvitation> = model<ICustomerInvitation>('CustomerInvitation', customerInvitationSchema);
