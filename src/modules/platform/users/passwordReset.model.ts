/**
 * PasswordReset model (platform collection `passwordresets`): one-time password-reset tokens.
 * Only the SHA-256 hash of the token is stored; valid for 1 hour; usable once (usedAt).
 * Expired rows are removed by a TTL index. Written through passwordReset.service.ts.
 */
import { Schema, model, Types, Model } from 'mongoose';

export interface IPasswordReset {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  usedAt?: Date | null;
  requestedBy: 'user' | 'super_admin';
  createdAt: Date;
}

const passwordResetSchema = new Schema<IPasswordReset>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
    requestedBy: { type: String, enum: ['user', 'super_admin'], required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, strict: 'throw' }
);

passwordResetSchema.index({ tokenHash: 1 }, { unique: true });
passwordResetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const PasswordReset: Model<IPasswordReset> = model<IPasswordReset>('PasswordReset', passwordResetSchema);
