/**
 * Session model (platform collection `sessions`): one row per signed-in device.
 *
 * Holds only an HMAC hash of the current refresh token (the token itself lives in an httpOnly
 * cookie), the previous hash for a 30-second rotation grace window (two browser tabs refreshing
 * at once), and revocation and expiry data. Expired rows are removed by a TTL index.
 * Access tokens carry the session id (`sid`), so revoking a session stops its access tokens too.
 * Written only through session.service.ts.
 */
import { Schema, model, Types, Model } from 'mongoose';

// 'customer': Insuraa Customer app sessions (userId is then a CustomerAccount id, not a User id).
export const SESSION_SCOPES = ['tenant', 'platform', 'customer'] as const;
export type SessionScope = (typeof SESSION_SCOPES)[number];

export interface ISession {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  scope: SessionScope;
  tokenHash: string;
  prevTokenHash?: string | null;
  rotatedAt?: Date | null;
  expiresAt: Date;
  lastUsedAt: Date;
  revokedAt?: Date | null;
  revokedReason?: string | null;
  userAgent?: string | null;
  ip?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const hideHashes = (_doc: unknown, ret: Record<string, unknown>) => {
  delete ret.tokenHash;
  delete ret.prevTokenHash;
  delete ret.__v;
  return ret;
};

const sessionSchema = new Schema<ISession>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    scope: { type: String, enum: SESSION_SCOPES, required: true, immutable: true },
    tokenHash: { type: String, required: true },
    prevTokenHash: { type: String, default: null },
    rotatedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: () => new Date() },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null, match: /^[A-Z][A-Z0-9_]{1,63}$/ },
    userAgent: { type: String, default: null, maxlength: 200 },
    ip: { type: String, default: null, maxlength: 64 },
  },
  { timestamps: true, strict: 'throw', toJSON: { transform: hideHashes }, toObject: { transform: hideHashes } }
);

sessionSchema.index({ tokenHash: 1 }, { unique: true });
// "My devices" and logout-everywhere.
sessionSchema.index({ userId: 1, scope: 1, revokedAt: 1 });
// Cleanup: MongoDB deletes the row once expiresAt has passed.
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Session: Model<ISession> = model<ISession>('Session', sessionSchema);
