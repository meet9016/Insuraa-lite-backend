/**
 * CustomerAccount model (platform collection `customeraccounts`): one login identity for a person who
 * is a CUSTOMER of one or more agencies (Insuraa Customer mobile app). Not a staff user: staff live in
 * `users` + `memberships`; customers live here + `customerlinks` (customerLink.model.ts), which point
 * to the agency's own Customer record in that agency's database. The account never copies or
 * overwrites the agency's Customer record.
 *
 * - Created only by accepting a staff invitation with an email OTP (customerInvitation.service.ts):
 *   there is no self-registration. Only VERIFIED identifiers are stored (email now; mobile once an
 *   SMS provider exists), each unique among accounts that are not deleted.
 * - Password: bcrypt hash (cost 12), never selected by default, hashed in pre('save') like User.
 * - sessionVersion: increment to invalidate every access token of the account (logout everywhere,
 *   password change / reset).
 * - failedLogins / lockedUntil: 5 wrong passwords lock sign-in for 15 minutes.
 * - status: active | locked (support lock) | deletion_pending (account deletion requested) | deleted.
 * Written only through the customerAccounts services.
 */
import { Schema, model, Types, Model } from 'mongoose';
import bcrypt from 'bcryptjs';

export const CUSTOMER_LANGUAGES = ['en', 'gu', 'hi'] as const;
export type CustomerLanguage = (typeof CUSTOMER_LANGUAGES)[number];
export const CUSTOMER_ACCOUNT_STATUSES = ['active', 'locked', 'deletion_pending', 'deleted'] as const;
export const CUSTOMER_PASSWORD_BCRYPT_COST = 12;

export interface ICustomerAccount {
  _id: Types.ObjectId;
  name: string;
  email?: string | null;
  emailVerifiedAt?: Date | null;
  mobile?: string | null;
  mobileVerifiedAt?: Date | null;
  password?: string;
  status: (typeof CUSTOMER_ACCOUNT_STATUSES)[number];
  sessionVersion: number;
  failedLogins: number;
  lockedUntil?: Date | null;
  preferredLanguage: CustomerLanguage;
  lastLoginAt?: Date | null;
  lastLinkId?: Types.ObjectId | null;
  deletionRequestedAt?: Date | null;
  /** Push notification preferences (in-app notifications are always kept). */
  notificationPrefs: { push: boolean; renewals: boolean; documents: boolean; requests: boolean; claims: boolean };
  createdAt: Date;
  updatedAt: Date;
}

export interface CustomerAccountMethods {
  comparePassword(candidate: string): Promise<boolean>;
}
type CustomerAccountModel = Model<ICustomerAccount, object, CustomerAccountMethods>;

const hidden = (_doc: unknown, ret: Record<string, unknown>) => {
  delete ret.password;
  delete ret.sessionVersion;
  delete ret.failedLogins;
  delete ret.__v;
  return ret;
};

const customerAccountSchema = new Schema<ICustomerAccount, CustomerAccountModel, CustomerAccountMethods>(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    email: { type: String, lowercase: true, trim: true, maxlength: 254, default: null, match: [/^\S+@\S+\.\S+$/, 'Invalid email address'] },
    emailVerifiedAt: { type: Date, default: null },
    mobile: { type: String, trim: true, default: null, match: [/^\d{10}$/, 'Invalid mobile number'] },
    mobileVerifiedAt: { type: Date, default: null },
    password: { type: String, required: true, select: false },
    status: { type: String, enum: CUSTOMER_ACCOUNT_STATUSES, default: 'active' },
    sessionVersion: { type: Number, default: 0 },
    failedLogins: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    preferredLanguage: { type: String, enum: CUSTOMER_LANGUAGES, default: 'en' },
    lastLoginAt: { type: Date, default: null },
    lastLinkId: { type: Schema.Types.ObjectId, default: null },
    deletionRequestedAt: { type: Date, default: null },
    notificationPrefs: {
      push: { type: Boolean, default: true },
      renewals: { type: Boolean, default: true },
      documents: { type: Boolean, default: true },
      requests: { type: Boolean, default: true },
      claims: { type: Boolean, default: true },
    },
  },
  { timestamps: true, toJSON: { transform: hidden }, toObject: { transform: hidden } }
);

// Sign-in identifiers: unique among accounts that are not deleted.
customerAccountSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' }, status: { $in: ['active', 'locked', 'deletion_pending'] } } });
customerAccountSchema.index({ mobile: 1 }, { unique: true, partialFilterExpression: { mobile: { $type: 'string' }, status: { $in: ['active', 'locked', 'deletion_pending'] } } });

customerAccountSchema.pre('validate', function () {
  if (!this.email && !this.mobile) this.invalidate('email', 'An account needs a verified email or mobile number.');
});

customerAccountSchema.pre('save', async function () {
  if (!this.isModified('password') || !this.password) return;
  this.password = await bcrypt.hash(this.password, CUSTOMER_PASSWORD_BCRYPT_COST);
});

customerAccountSchema.methods.comparePassword = async function (candidate: string): Promise<boolean> {
  if (!this.password) return false;
  return bcrypt.compare(candidate, this.password);
};

export const CustomerAccount = model<ICustomerAccount, CustomerAccountModel>('CustomerAccount', customerAccountSchema);

/** A loaded account document (with comparePassword). */
export type CustomerAccountDocument = InstanceType<typeof CustomerAccount>;
