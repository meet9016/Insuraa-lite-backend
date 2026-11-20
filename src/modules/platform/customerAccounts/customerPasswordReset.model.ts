/**
 * CustomerPasswordReset model (platform collection `customerpasswordresets`): one "forgot password"
 * attempt of a customer account.
 *
 * Flow: a 6-digit OTP is emailed to the account's verified email (10 minutes, 5 attempts). A correct
 * OTP is exchanged for a one-time reset token (15 minutes), which sets the new password once.
 * Only hashes are stored. A new request replaces the account's previous one. Rows are removed by a
 * TTL index one day after they were created.
 */
import { Schema, model, Types, Model } from 'mongoose';

export interface ICustomerPasswordReset {
  _id: Types.ObjectId;
  accountId: Types.ObjectId;
  channel: 'email';
  otpHash?: string | null;
  otpExpiresAt: Date;
  attempts: number;
  resetTokenHash?: string | null;
  resetTokenExpiresAt?: Date | null;
  usedAt?: Date | null;
  supersededAt?: Date | null;
  ip?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const customerPasswordResetSchema = new Schema<ICustomerPasswordReset>(
  {
    accountId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    channel: { type: String, enum: ['email'], default: 'email' },
    otpHash: { type: String, default: null, select: false },
    otpExpiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    resetTokenHash: { type: String, default: null, select: false },
    resetTokenExpiresAt: { type: Date, default: null },
    usedAt: { type: Date, default: null },
    supersededAt: { type: Date, default: null },
    ip: { type: String, default: null, maxlength: 64 },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

customerPasswordResetSchema.index({ accountId: 1, createdAt: -1 });
customerPasswordResetSchema.index({ resetTokenHash: 1 }, { unique: true, partialFilterExpression: { resetTokenHash: { $type: 'string' } } });
customerPasswordResetSchema.index({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

export const CustomerPasswordReset: Model<ICustomerPasswordReset> = model<ICustomerPasswordReset>('CustomerPasswordReset', customerPasswordResetSchema);
