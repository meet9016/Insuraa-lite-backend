/**
 * User model (platform collection): one document per person, shared across tenants.
 * Stores login credentials (bcrypt-hashed), the isSuperAdmin flag, the platform staff role
 * (Insuraa's own sales team, see staff/platformRoles.ts), block status, trialUsed and
 * sessionVersion. Roles per tenant live in memberships, not here.
 */
import { Schema, model, Document, Model } from 'mongoose';
import bcrypt from 'bcryptjs';
import { PLATFORM_STAFF_ROLES, PlatformStaffRole } from '../staff/platformRoles.js';

/**
 * One document per human, shared across all tenants.
 * What a user can do inside a tenant lives in `memberships`, not here.
 */
export interface IUser extends Document {
  name: string;
  email: string;
  phone?: string;
  password?: string;
  isSuperAdmin: boolean;
  /**
   * Set only for Insuraa's own staff (e.g. a sales executive): they sign in to the Super Admin
   * panel with a platform token but reach only the CRM routes, for their assigned clients.
   * Staff never belong to a client company. null for everyone else.
   */
  platformRole?: PlatformStaffRole | null;
  status: 'active' | 'blocked';
  /** Set once the user has started a free trial, to stop repeat trials. */
  trialUsed: boolean;
  /** Increment to invalidate every token this user holds. */
  sessionVersion: number;
  mustChangePassword: boolean;
  /** Wrong passwords in a row; LOGIN_LOCK_AFTER of them lock sign-in (auth.service.ts verifyCredentials). */
  failedLogins?: number;
  lockedUntil?: Date | null;
  lastLoginAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  comparePassword(candidatePassword: string): Promise<boolean>;
}

const userSchema = new Schema<IUser>(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, 'Please provide a valid email address'],
    },
    phone: { type: String, trim: true },
    password: { type: String, required: true, minlength: 6, select: false },
    isSuperAdmin: { type: Boolean, default: false },
    platformRole: { type: String, enum: [...PLATFORM_STAFF_ROLES, null], default: null },
    status: { type: String, enum: ['active', 'blocked'], default: 'active' },
    trialUsed: { type: Boolean, default: false },
    sessionVersion: { type: Number, default: 0 },
    mustChangePassword: { type: Boolean, default: false },
    failedLogins: { type: Number, default: 0, select: false },
    lockedUntil: { type: Date, default: null, select: false },
    lastLoginAt: { type: Date },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.password;
        delete ret.sessionVersion;
        delete ret.failedLogins;
        delete ret.lockedUntil;
        delete ret.__v;
        return ret;
      },
    },
  }
);

userSchema.index({ phone: 1 }, { sparse: true });
// Staff list (Super Admin → Staff).
userSchema.index({ platformRole: 1, status: 1 }, { partialFilterExpression: { platformRole: { $type: 'string' } } });

userSchema.pre('save', async function () {
  if (!this.isModified('password') || !this.password) return;
  // Registration keeps only a bcrypt hash until the account is created; it sets this flag so the
  // hash is stored as it is (never hashed twice, never kept in plain text).
  if (this.$locals.passwordIsHash === true && /^\$2[aby]\$\d{2}\$.{53}$/.test(this.password)) return;
  this.password = await bcrypt.hash(this.password, 10);
});

userSchema.methods.comparePassword = async function (candidatePassword: string): Promise<boolean> {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

export const User: Model<IUser> = model<IUser>('User', userSchema);
