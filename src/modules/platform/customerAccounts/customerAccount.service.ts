/**
 * Customer accounts: sign-in, sessions, profile and passwords (Insuraa Customer app).
 *
 * - verifyCredentials: email or 10-digit mobile + password. Unknown account and wrong password give
 *   the same answer (INVALID_CREDENTIALS) after the same bcrypt work. 5 wrong passwords lock sign-in
 *   for 15 minutes (ACCOUNT_LOCKED with retryAfterSec).
 * - Sessions reuse sessions/session.service.ts with scope 'customer' (refresh-token rotation, reuse
 *   detection, device list). Logout everywhere and password changes bump sessionVersion.
 * - Forgot password: emailed OTP (10 min, 5 attempts) -> one-time reset token (15 min) -> new password;
 *   every session ends. Requests never reveal whether an account exists.
 * Identity events go to the platform audit log (never passwords, OTPs or tokens).
 */
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import * as SessionService from '../sessions/session.service.js';
import { SessionMeta } from '../sessions/session.service.js';
import * as EmailService from '../email/email.service.js';
import { emailDateTime } from '../email/email.config.js';
import * as AuditService from '../audit/audit.service.js';
import { forgetSessions } from './customerPush.js';
import { normalizePhone } from '../registrations/registration.service.js';
import { CustomerAccount, CustomerAccountDocument, CustomerLanguage, ICustomerAccount, CUSTOMER_PASSWORD_BCRYPT_COST } from './customerAccount.model.js';
import { CustomerPasswordReset } from './customerPasswordReset.model.js';
import { newOtp, otpHash, sameHash, sha256, OTP_MAX_ATTEMPTS, OTP_RESEND_COOLDOWN_MS, OTP_TTL_MS } from './customerSecrets.js';

const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60_000;
const RESET_TOKEN_TTL_MS = 15 * 60_000;
const LIVE = { $in: ['active', 'locked', 'deletion_pending'] as ICustomerAccount['status'][] };

const invalidLogin = () => ApiError.unauthorized('Incorrect email/mobile or password.', 'INVALID_CREDENTIALS');

const audit = (accountId: Types.ObjectId | string, action: string, metadata: Record<string, unknown> = {}) =>
  AuditService.record({ actor: { kind: 'customer', id: accountId.toString() }, action, resourceType: 'CustomerAccount', resourceId: accountId.toString(), metadata }).catch(() => undefined);

let dummyHash: string | null = null;
/** Same bcrypt cost for unknown accounts, so response time doesn't tell whether an account exists. */
const burnTime = async (password: string) => {
  dummyHash ??= await bcrypt.hash(crypto.randomBytes(16).toString('hex'), CUSTOMER_PASSWORD_BCRYPT_COST);
  await bcrypt.compare(password, dummyHash);
};

/** An email address or a 10-digit Indian mobile number, normalized for lookup. */
export const identifierFilter = (identifier: string): { email: string } | { mobile: string } | null => {
  const value = identifier.trim();
  if (value.includes('@')) return { email: value.toLowerCase() };
  const digits = normalizePhone(value).replace(/\D/g, '');
  return /^\d{10}$/.test(digits) ? { mobile: digits } : null;
};

const findByIdentifier = async (identifier: string): Promise<CustomerAccountDocument | null> => {
  const id = identifierFilter(identifier);
  if (!id) return null;
  return CustomerAccount.findOne({ ...id, status: LIVE }).select<CustomerAccountDocument>('+password');
};

export const toPublic = (a: CustomerAccountDocument) => ({
  id: a._id.toString(),
  name: a.name,
  email: a.email ?? null,
  emailVerified: !!a.emailVerifiedAt,
  mobile: a.mobile ?? null,
  mobileVerified: !!a.mobileVerifiedAt,
  preferredLanguage: a.preferredLanguage,
  createdAt: a.createdAt,
});

export const verifyCredentials = async (identifier: string, password: string): Promise<CustomerAccountDocument> => {
  const account = await findByIdentifier(identifier);
  if (!account) {
    await burnTime(password);
    throw invalidLogin();
  }
  const ok = await account.comparePassword(password);
  const lockedUntil = account.lockedUntil?.getTime() ?? 0;
  if (lockedUntil > Date.now()) {
    throw new ApiError(423, 'Too many wrong passwords. Try again later or reset your password.', { retryAfterSec: Math.ceil((lockedUntil - Date.now()) / 1000) }, 'ACCOUNT_LOCKED');
  }
  if (!ok) {
    const updated = await CustomerAccount.findOneAndUpdate({ _id: account._id }, { $inc: { failedLogins: 1 } }, { returnDocument: 'after' });
    if (updated && updated.failedLogins >= LOCK_AFTER) {
      await CustomerAccount.updateOne({ _id: account._id }, { $set: { lockedUntil: new Date(Date.now() + LOCK_MS), failedLogins: 0 } });
      await audit(account._id, 'customer.login.locked');
    } else {
      await audit(account._id, 'customer.login.failed');
    }
    throw invalidLogin();
  }
  if (account.status !== 'active') throw ApiError.forbidden('This account is not active. Please contact support.', 'ACCOUNT_DISABLED');
  if (account.failedLogins || account.lockedUntil) await CustomerAccount.updateOne({ _id: account._id }, { $set: { failedLogins: 0, lockedUntil: null } });
  return account;
};

/** Starts a device session after a successful sign-in (or activation). */
export const startSession = async (account: CustomerAccountDocument, meta: SessionMeta, via: 'login' | 'activation') => {
  const created = await SessionService.create(account._id, 'customer', meta);
  await CustomerAccount.updateOne({ _id: account._id }, { $set: { lastLoginAt: new Date() } });
  await audit(account._id, 'customer.login.succeeded', { via, sessionId: created.session._id.toString() });
  return created;
};

export const updateProfile = async (account: CustomerAccountDocument, input: { name?: string; preferredLanguage?: CustomerLanguage }) => {
  if (input.name !== undefined) account.name = input.name;
  if (input.preferredLanguage !== undefined) account.preferredLanguage = input.preferredLanguage;
  await account.save();
  return account;
};

export const sessions = async (accountId: Types.ObjectId, currentSessionId: string) =>
  (await SessionService.listActive(accountId, currentSessionId, 'customer')).map((s) => ({ id: s.id, device: s.userAgent ?? null, createdAt: s.createdAt, lastUsedAt: s.lastUsedAt, current: s.current }));

export const revokeSession = async (accountId: Types.ObjectId, sessionId: string) => {
  if (!Types.ObjectId.isValid(sessionId) || !(await SessionService.revoke(sessionId, accountId, 'REVOKED_BY_USER', 'customer'))) throw ApiError.notFound('Session not found.');
  await audit(accountId, 'customer.session.revoked', { sessionId });
};

export const logout = async (accountId: Types.ObjectId, sessionId: string) => {
  await SessionService.revoke(sessionId, accountId, 'LOGOUT', 'customer');
  if (Types.ObjectId.isValid(sessionId)) await forgetSessions({ sessionId: new Types.ObjectId(sessionId) });
  await audit(accountId, 'customer.logout');
};

/** Ends every session of the account and invalidates every access token (sessionVersion). */
export const logoutEverywhere = async (accountId: Types.ObjectId, reason = 'LOGOUT_ALL') => {
  await CustomerAccount.updateOne({ _id: accountId }, { $inc: { sessionVersion: 1 } });
  const count = await SessionService.revokeAll(accountId, reason, undefined, 'customer');
  await forgetSessions({ accountId });
  await audit(accountId, 'customer.logout_all', { sessions: count, reason });
};

/** Changes the password; other devices are signed out (the current session stays). */
export const changePassword = async (accountId: Types.ObjectId, currentPassword: string, newPassword: string, sessionId: string) => {
  const account = await CustomerAccount.findById(accountId).select('+password');
  if (!account || !(await account.comparePassword(currentPassword))) throw ApiError.badRequest('Your current password is not correct.', 'CURRENT_PASSWORD_INVALID');
  account.password = newPassword;
  account.sessionVersion += 1;
  await account.save();
  await SessionService.revokeAll(accountId, 'PASSWORD_CHANGED', sessionId, 'customer');
  await audit(accountId, 'customer.password.changed');
  // The password is already saved: a problem with the notice never fails the request.
  if (account.email && account.emailVerifiedAt) {
    await EmailService.send({
      template: 'customer_password_changed',
      to: account.email,
      data: { language: account.preferredLanguage, changedAt: emailDateTime(new Date()), scope: 'others' },
      related: { type: 'CustomerAccount', id: account._id.toString() },
      dedupeKey: `customer_password_changed:${account._id.toString()}:v${account.sessionVersion}`,
    }).catch((error: Error) => console.error(`Password-changed notice could not be queued: ${error.name}`));
  }
  return account;
};

// ---------- forgot password ----------

export const requestPasswordReset = async (identifier: string, meta: { ip?: string }) => {
  const filter = identifierFilter(identifier);
  const account = filter ? await CustomerAccount.findOne({ ...filter, status: 'active' as const }) : null;
  if (!account?.email || !account.emailVerifiedAt) return;
  const latest = await CustomerPasswordReset.findOne({ accountId: account._id, usedAt: null, supersededAt: null }).sort({ createdAt: -1 }).lean();
  if (latest && latest.createdAt.getTime() > Date.now() - OTP_RESEND_COOLDOWN_MS) return; // cooldown: silently skip
  await CustomerPasswordReset.updateMany({ accountId: account._id, usedAt: null, supersededAt: null }, { $set: { supersededAt: new Date() } });
  const _id = new Types.ObjectId();
  const code = newOtp();
  await CustomerPasswordReset.create({ _id, accountId: account._id, otpHash: otpHash(_id, code), otpExpiresAt: new Date(Date.now() + OTP_TTL_MS), ip: meta.ip?.slice(0, 64) ?? null });
  await EmailService.send({ template: 'customer_password_reset_otp', to: account.email, data: { language: account.preferredLanguage, otp: code }, related: { type: 'CustomerAccount', id: account._id.toString() } });
  await audit(account._id, 'customer.password.reset_requested');
};

const otpRejected = () => ApiError.badRequest('That code is not correct or has expired.', 'OTP_INVALID');

/** A correct OTP is exchanged for a one-time reset token (15 minutes). */
export const verifyPasswordResetOtp = async (identifier: string, otp: string) => {
  const filter = identifierFilter(identifier);
  const account = filter ? await CustomerAccount.findOne({ ...filter, status: 'active' as const }).select('_id').lean() : null;
  if (!account) throw otpRejected();
  const current = await CustomerPasswordReset.findOne({ accountId: account._id, usedAt: null, supersededAt: null, resetTokenHash: null }).sort({ createdAt: -1 }).lean();
  if (!current || current.otpExpiresAt.getTime() <= Date.now()) throw otpRejected();
  const counted = await CustomerPasswordReset.findOneAndUpdate({ _id: current._id, attempts: { $lt: OTP_MAX_ATTEMPTS }, resetTokenHash: null }, { $inc: { attempts: 1 } }, { returnDocument: 'after' }).select('+otpHash');
  if (!counted || !sameHash(counted.otpHash, otpHash(counted._id, otp))) throw otpRejected();
  const resetToken = crypto.randomBytes(32).toString('base64url');
  const issued = await CustomerPasswordReset.updateOne(
    { _id: counted._id, resetTokenHash: null },
    { $set: { resetTokenHash: sha256(resetToken), resetTokenExpiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS), otpHash: null } }
  );
  if (issued.modifiedCount !== 1) throw otpRejected();
  return { resetToken, expiresInSec: RESET_TOKEN_TTL_MS / 1000 };
};

export const resetPassword = async (resetToken: string, newPassword: string) => {
  const reset = await CustomerPasswordReset.findOneAndUpdate(
    { resetTokenHash: sha256(resetToken), usedAt: null, supersededAt: null, resetTokenExpiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date() } },
    { returnDocument: 'after' }
  ).lean();
  if (!reset) throw ApiError.badRequest('This reset has expired. Please start again.', 'RESET_TOKEN_INVALID');
  const account = await CustomerAccount.findOne({ _id: reset.accountId, status: 'active' }).select('+password');
  if (!account) throw ApiError.badRequest('This reset has expired. Please start again.', 'RESET_TOKEN_INVALID');
  account.password = newPassword;
  account.sessionVersion += 1;
  account.failedLogins = 0;
  account.lockedUntil = null;
  await account.save();
  await SessionService.revokeAll(account._id, 'PASSWORD_RESET', undefined, 'customer');
  await audit(account._id, 'customer.password.reset');
  if (account.email) {
    await EmailService.send({
      template: 'customer_password_changed',
      to: account.email,
      data: { language: account.preferredLanguage, changedAt: emailDateTime(new Date()) },
      related: { type: 'CustomerAccount', id: account._id.toString() },
      dedupeKey: `customer_password_changed:${reset._id.toString()}`,
    });
  }
};
