/**
 * Registration model (platform collection `registrations`): a self-service signup that is waiting
 * for its email and phone to be verified. Nothing else (user, company, Atlas resources) exists
 * until it is COMPLETED (registration.service.ts).
 *
 * Secrets are stored only as hashes: the registration token (held by the browser), the email
 * link token, the SMS OTP and the chosen password (bcrypt). A pending registration is deleted
 * automatically 24 hours after it was started (TTL index); a completed one is kept for audit and
 * as proof that its company was registered (provisioning checks it).
 */
import { Schema, model, Types, Model } from 'mongoose';

export const REGISTRATION_STATUSES = ['PENDING', 'COMPLETED', 'CANCELLED'] as const;
export const REGISTRATION_TTL_MS = 24 * 60 * 60 * 1000;

export interface IRegistration {
  _id: Types.ObjectId;
  status: (typeof REGISTRATION_STATUSES)[number];
  /** sha256 of the token the browser keeps for this registration. */
  tokenHash: string;
  fullName: string;
  email: string;
  /** 10-digit Indian mobile number. */
  phone: string;
  /** bcrypt hash of the chosen password (new account), or null when an existing account signs up. */
  passwordHash?: string | null;
  existingUserId?: Types.ObjectId | null;
  /**
   * Set when this email can't start a trial (it already used one, or belongs to a Super Admin).
   * Never shown in the API response (same answer as any registration): the email gets a notice
   * instead of a confirmation link, so the registration can't be completed.
   */
  blockedReason?: 'TRIAL_ALREADY_USED' | 'SUPERADMIN_EMAIL' | null;
  companyName: string;
  gst?: { number: string; verifiedAt: Date; legalName?: string | null; formatOnly: boolean } | null;
  address: { line1: string; line2?: string; city: string; state: string; country: string; pincode: string };
  emailVerification: { tokenHash: string; sendCount: number; lastSentAt?: Date | null; verifiedAt?: Date | null };
  phoneVerification: { codeHash?: string | null; codeExpiresAt?: Date | null; attempts: number; sendCount: number; lastSentAt?: Date | null; verifiedAt?: Date | null };
  tenantId?: Types.ObjectId | null;
  completedAt?: Date | null;
  /** Pending registrations are removed at this time (TTL). Cleared when completed. */
  expiresAt?: Date | null;
  ip?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const registrationSchema = new Schema<IRegistration>(
  {
    status: { type: String, enum: REGISTRATION_STATUSES, default: 'PENDING' },
    tokenHash: { type: String, required: true, unique: true, select: false },
    fullName: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, required: true, match: /^[6-9][0-9]{9}$/ },
    passwordHash: { type: String, default: null, select: false },
    existingUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    blockedReason: { type: String, enum: ['TRIAL_ALREADY_USED', 'SUPERADMIN_EMAIL', null], default: null },
    companyName: { type: String, required: true, trim: true, maxlength: 150 },
    gst: {
      type: { number: String, verifiedAt: Date, legalName: { type: String, default: null }, formatOnly: Boolean, _id: false },
      default: null,
    },
    address: {
      line1: { type: String, required: true, trim: true, maxlength: 200 },
      line2: { type: String, trim: true, maxlength: 200 },
      city: { type: String, required: true, trim: true, maxlength: 100 },
      state: { type: String, required: true, trim: true, maxlength: 100 },
      country: { type: String, required: true, trim: true, maxlength: 100 },
      pincode: { type: String, required: true, match: /^[1-9][0-9]{5}$/ },
    },
    emailVerification: {
      tokenHash: { type: String, required: true, select: false },
      sendCount: { type: Number, default: 1 },
      lastSentAt: { type: Date, default: null },
      verifiedAt: { type: Date, default: null },
    },
    phoneVerification: {
      codeHash: { type: String, default: null, select: false },
      codeExpiresAt: { type: Date, default: null },
      attempts: { type: Number, default: 0 },
      sendCount: { type: Number, default: 0 },
      lastSentAt: { type: Date, default: null },
      verifiedAt: { type: Date, default: null },
    },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null },
    completedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: () => new Date(Date.now() + REGISTRATION_TTL_MS) },
    ip: { type: String, default: null },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

// Pending registrations disappear after 24 hours; completed ones have no expiresAt.
registrationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
registrationSchema.index({ 'emailVerification.tokenHash': 1 }, { unique: true });
registrationSchema.index({ email: 1, status: 1 });
registrationSchema.index({ phone: 1, status: 1 });
registrationSchema.index({ tenantId: 1 }, { unique: true, partialFilterExpression: { tenantId: { $type: 'objectId' } } });

export const Registration: Model<IRegistration> = model<IRegistration>('Registration', registrationSchema);
