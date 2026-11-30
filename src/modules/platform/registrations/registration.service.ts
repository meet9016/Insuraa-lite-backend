/**
 * Self-service company registration (7-day free trial), step by step:
 *
 *   start()        details checked: email/phone/GST not already used for a trial, GST verified
 *                  (if entered), pincode and state checked with the pincode service. Stores a
 *                  PENDING registration, emails a confirmation link and texts a 6-digit code.
 *   verifyEmail()  the link from the email (works once; may be opened on another device).
 *   verifyPhone()  the SMS code: 10 minutes, at most 5 tries per code.
 *   resend()       a new link or code (30 s apart, at most 5 of each).
 *   complete()     only when both are verified, in ONE transaction: the Admin user (or the
 *                  existing account), the company (origin 'registration') and the owner membership.
 *                  Then the SAME provisioning as a Super Admin-created client is requested
 *                  (10 steps, own Atlas project + M0 cluster); the trial starts when it is ready.
 *
 * Duplicates: one trial per email, per phone and per GST number, EVER (also after a deleted trial:
 * the completed registration and the deleted client's record keep them), checked at start and again
 * inside the completing transaction (unique indexes close the race). A Super Admin can still create a
 * returning customer manually. A registration can complete only once.
 *
 * No account discovery, no password testing: start() gives the SAME answer for every email, never
 * checks a password, and never says whether an account exists or already used its trial. Instead
 * the email address itself is told: a usable email gets the confirmation link; an email that can't
 * start a trial gets a notice (and the registration can never be completed). An existing account
 * that confirms its email (proving it owns it) creates its company with its existing password; the
 * password typed here is then ignored. Passwords are checked only by the login.
 *
 * Abuse limits: per IP (routes), and per mobile number and per email address whatever the IP:
 * REGISTRATION_MESSAGES_PER_HOUR / _PER_DAY messages across all registrations (takeQuota), plus
 * per registration at most 5 sends, 30 s apart. A new code replaces the previous one. Registration is unavailable (503 REGISTRATION_UNAVAILABLE) while email or SMS
 * sending isn't possible (in production that means until real providers are connected).
 */
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { withTransaction } from '../../../core/db/transaction.js';
import { User, IUser } from '../users/user.model.js';
import { Membership } from '../memberships/membership.model.js';
import { TenantRole } from '../memberships/roles.js';
import { Tenant, ITenant } from '../tenants/tenant.model.js';
import { initialState, uniqueSlug } from '../tenants/tenant.service.js';
import * as AuditService from '../audit/audit.service.js';
import * as EmailService from '../email/email.service.js';
import { emailDate } from '../email/email.config.js';
import * as SmsService from '../integrations/sms.service.js';
import * as GstService from '../integrations/gst.service.js';
import * as PincodeService from '../integrations/pincode.service.js';
import { Registration, IRegistration } from './registration.model.js';
import { takeQuota } from './registrationThrottle.model.js';
import { isPlatformAccount } from '../staff/platformRoles.js';

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 30 * 1000;
const MAX_SENDS = 5;

export interface RegistrationStartInput {
  fullName: string;
  email: string;
  password: string;
  companyName: string;
  phone: string;
  gstNumber?: string;
  address: { line1: string; line2?: string; pincode: string; city: string; state: string; country?: string };
}

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const otpHash = (id: Types.ObjectId, code: string) => crypto.createHmac('sha256', env.JWT_SECRET).update(`${id.toString()}:${code}`).digest('hex');
const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const normalizePhone = (raw: string) => raw.replace(/[\s()-]/g, '').replace(/^(\+91|0091|91(?=\d{10}$)|0(?=\d{10}$))/, '');
const maskEmail = (email: string) => email.replace(/^(.)(.*)(@.*)$/, (_m, a: string, b: string, c: string) => `${a}${'*'.repeat(Math.min(b.length, 6))}${c}`);
const maskPhone = (phone: string) => `******${phone.slice(-4)}`;

/** Any company with this mobile/GST, including deleted ones (one trial ever). */
const companyWith = (field: 'contact.phone' | 'contact.gstNumber', value: string) => Tenant.exists({ [field]: value } as Record<string, unknown>);

/** Email and SMS must both be deliverable, otherwise nobody can finish verifying. */
const assertAvailable = () => {
  if (!EmailService.isAvailable() || !SmsService.isAvailable()) {
    throw ApiError.serviceUnavailable('Online registration is not available right now. Please contact Insuraa to open an account.', 'REGISTRATION_UNAVAILABLE');
  }
};

const duplicate = (message: string, code: string) => ApiError.conflict(message, code);

const HOUR_MS = 60 * 60 * 1000;
const tooMany = () => new ApiError(429, 'Too many verification messages were requested for this email or mobile number. Please try again later.', undefined, 'VERIFICATION_LIMIT');

/** One more message to this phone/email, within the per-hour and per-day limits (any IP, any registration). */
const allowMessage = async (kind: 'sms' | 'email', address: string): Promise<boolean> =>
  (await takeQuota(kind, address, env.REGISTRATION_MESSAGES_PER_HOUR, HOUR_MS)) && (await takeQuota(kind, address, env.REGISTRATION_MESSAGES_PER_DAY, 24 * HOUR_MS));

const NOTICE_REASONS: Record<NonNullable<IRegistration['blockedReason']>, string> = {
  TRIAL_ALREADY_USED: 'a free trial has already been used with it',
  SUPERADMIN_EMAIL: 'it belongs to an Insuraa administrator account',
};

export const start = async (input: RegistrationStartInput, meta: { ip?: string } = {}) => {
  assertAvailable();
  const email = input.email.toLowerCase().trim();
  const phone = normalizePhone(input.phone);
  if (!/^[6-9][0-9]{9}$/.test(phone)) throw ApiError.badRequest('Enter a valid 10-digit Indian mobile number.', 'PHONE_INVALID');
  const gstNumber = input.gstNumber?.trim() ? input.gstNumber.trim().toUpperCase() : undefined;

  // The email: looked up, but the answer is the same whatever is found (see the header).
  const [usedTrial, user] = await Promise.all([Registration.exists({ email, status: 'COMPLETED' }), User.findOne({ email }).select('isSuperAdmin platformRole trialUsed').lean()]);
  const blockedReason: IRegistration['blockedReason'] = isPlatformAccount(user) ? 'SUPERADMIN_EMAIL' : usedTrial || user?.trialUsed ? 'TRIAL_ALREADY_USED' : null;
  // Hashed for every request (same work and timing whether or not the email has an account).
  const passwordHash = await bcrypt.hash(input.password, 10);
  if (await companyWith('contact.phone', phone)) throw duplicate('This mobile number is already registered with Insuraa.', 'PHONE_ALREADY_REGISTERED');

  let gst: IRegistration['gst'] = null;
  if (gstNumber) {
    if (await companyWith('contact.gstNumber', gstNumber)) throw duplicate('This GST number is already registered with Insuraa.', 'GST_ALREADY_REGISTERED');
    if (!GstService.isAvailable()) throw ApiError.serviceUnavailable('GST numbers cannot be verified right now. Leave GST empty, or try again later.', 'GST_VERIFICATION_UNAVAILABLE');
    const result = await GstService.verify(gstNumber);
    if (!result.valid) throw ApiError.badRequest('This GST number could not be verified. Check it and try again.', 'GST_INVALID');
    gst = { number: gstNumber, verifiedAt: new Date(), legalName: result.legalName ?? null, formatOnly: result.formatOnly };
  }

  // Address: the pincode must exist and belong to the chosen state (when the lookup is reachable).
  const address = { ...input.address, country: input.address.country?.trim() || 'India' };
  const place = await PincodeService.lookup(address.pincode);
  if (place === 'not_found') throw ApiError.badRequest('This pincode was not found. Check it and try again.', 'PINCODE_INVALID');
  if (place !== 'unavailable') {
    if (!place.places.some((p) => sameText(p.state, address.state))) {
      throw ApiError.badRequest(`Pincode ${address.pincode} is in ${place.state}. Check the state or pincode.`, 'PINCODE_STATE_MISMATCH');
    }
    address.country = place.country;
  }

  // Message limits for this mobile number and email address, whatever the IP (checked last, so
  // only a registration that will really send counts).
  if (!(await allowMessage('sms', phone)) || !(await allowMessage('email', email))) throw tooMany();

  // A new start replaces this person's earlier unfinished registrations.
  await Registration.updateMany({ status: 'PENDING', $or: [{ email }, { phone }] }, { $set: { status: 'CANCELLED', expiresAt: new Date() } });

  const registrationToken = crypto.randomBytes(32).toString('base64url');
  const emailToken = crypto.randomBytes(32).toString('base64url');
  const registration = await Registration.create({
    tokenHash: sha256(registrationToken),
    fullName: input.fullName.trim(),
    email,
    phone,
    passwordHash: user ? null : passwordHash,
    existingUserId: user?._id ?? null,
    blockedReason,
    companyName: input.companyName.trim(),
    gst,
    address,
    emailVerification: { tokenHash: sha256(emailToken), sendCount: 1, lastSentAt: new Date() },
    phoneVerification: { attempts: 0, sendCount: 0 },
    ip: meta.ip ?? null,
  });
  const emailSent = blockedReason ? await sendNotice(registration, blockedReason) : await sendEmailLink(registration, emailToken);
  const smsSent = await sendOtp(registration);
  await AuditService.record({ actor: { kind: 'system', id: 'registration' }, action: 'registration.started', resourceType: 'Registration', resourceId: registration._id.toString() });
  return {
    registrationToken,
    expiresAt: registration.expiresAt,
    email: maskEmail(email),
    phone: maskPhone(phone),
    gstVerified: Boolean(gst),
    emailSent,
    smsSent,
  };
};

const sendEmailLink = async (registration: IRegistration, emailToken: string): Promise<boolean> => {
  const link = `${env.CLIENT_URL.replace(/\/+$/, '')}/register/verify-email?token=${encodeURIComponent(emailToken)}`;
  const { accepted } = await EmailService.send({
    template: 'email_verification',
    to: registration.email,
    data: { organizationName: registration.companyName, link },
    related: { type: 'Registration', id: registration._id.toString() },
  });
  return accepted;
};

/** Tells the email address why it can't start a trial (instead of a confirmation link). */
const sendNotice = async (registration: IRegistration, reason: NonNullable<IRegistration['blockedReason']>): Promise<boolean> => {
  const { accepted } = await EmailService.send({
    template: 'registration_notice',
    to: registration.email,
    data: { organizationName: registration.companyName, reason: NOTICE_REASONS[reason], link: `${env.CLIENT_URL.replace(/\/+$/, '')}/login` },
    related: { type: 'Registration', id: registration._id.toString() },
  });
  return accepted;
};

const sendOtp = async (registration: IRegistration): Promise<boolean> => {
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  await Registration.updateOne(
    { _id: registration._id },
    {
      $set: { 'phoneVerification.codeHash': otpHash(registration._id, code), 'phoneVerification.codeExpiresAt': new Date(Date.now() + OTP_TTL_MS), 'phoneVerification.attempts': 0, 'phoneVerification.lastSentAt': new Date() },
      $inc: { 'phoneVerification.sendCount': 1 },
    }
  );
  return SmsService.send(`+91${registration.phone}`, `Your Insuraa verification code is ${code}. It expires in 10 minutes. Do not share it.`, 'registration_otp');
};

/** The pending registration this browser holds, or 404 (expired, finished or unknown). */
const load = async (registrationToken: string, extraFields = '') => {
  const registration = await Registration.findOne({ tokenHash: sha256(registrationToken), status: 'PENDING' }).select(extraFields);
  if (!registration || (registration.expiresAt && registration.expiresAt.getTime() <= Date.now())) {
    throw new ApiError(404, 'This registration has expired or was already finished. Please start again.', undefined, 'REGISTRATION_NOT_FOUND');
  }
  return registration;
};

export const status = async (registrationToken: string) => {
  const r = await load(registrationToken);
  return {
    email: maskEmail(r.email),
    phone: maskPhone(r.phone),
    emailVerified: Boolean(r.emailVerification.verifiedAt),
    phoneVerified: Boolean(r.phoneVerification.verifiedAt),
    expiresAt: r.expiresAt,
  };
};

/** The emailed link. Works once per link; opening it again after success is harmless. */
export const verifyEmail = async (token: string) => {
  const registration = await Registration.findOne({ 'emailVerification.tokenHash': sha256(token), status: 'PENDING', blockedReason: null, expiresAt: { $gt: new Date() } }).lean();
  if (!registration) throw ApiError.badRequest('This confirmation link is invalid or has expired.', 'VERIFICATION_LINK_INVALID');
  if (!registration.emailVerification.verifiedAt) {
    await Registration.updateOne({ _id: registration._id, 'emailVerification.verifiedAt': null }, { $set: { 'emailVerification.verifiedAt': new Date() } });
  }
  return { emailVerified: true, phoneVerified: Boolean(registration.phoneVerification?.verifiedAt) };
};

export const verifyPhone = async (registrationToken: string, otp: string) => {
  const r = await load(registrationToken, '+phoneVerification.codeHash');
  if (r.phoneVerification.verifiedAt) return { phoneVerified: true, emailVerified: Boolean(r.emailVerification.verifiedAt) };
  if (!r.phoneVerification.codeHash || !r.phoneVerification.codeExpiresAt || r.phoneVerification.codeExpiresAt.getTime() <= Date.now()) {
    throw ApiError.badRequest('This code has expired. Ask for a new one.', 'OTP_EXPIRED');
  }
  // Count the try first (atomically), so parallel guesses can't exceed the limit.
  const counted = await Registration.findOneAndUpdate(
    { _id: r._id, 'phoneVerification.attempts': { $lt: OTP_MAX_ATTEMPTS } },
    { $inc: { 'phoneVerification.attempts': 1 } },
    { returnDocument: 'after' }
  ).lean();
  if (!counted) throw new ApiError(429, 'Too many wrong codes. Ask for a new code.', undefined, 'OTP_LOCKED');
  const expected = Buffer.from(r.phoneVerification.codeHash, 'hex');
  const given = Buffer.from(otpHash(r._id, otp), 'hex');
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    const left = OTP_MAX_ATTEMPTS - counted.phoneVerification.attempts;
    throw ApiError.badRequest(left > 0 ? `That code is not correct. ${left} attempt(s) left.` : 'That code is not correct. Ask for a new code.', 'OTP_INVALID');
  }
  await Registration.updateOne({ _id: r._id }, { $set: { 'phoneVerification.verifiedAt': new Date(), 'phoneVerification.codeHash': null } });
  return { phoneVerified: true, emailVerified: Boolean(r.emailVerification.verifiedAt) };
};

export const resend = async (registrationToken: string, channel: 'email' | 'sms') => {
  const r = await load(registrationToken, '+blockedReason');
  const state = channel === 'email' ? r.emailVerification : r.phoneVerification;
  if (state.verifiedAt) return { sent: false, alreadyVerified: true };
  if (state.sendCount >= MAX_SENDS) throw new ApiError(429, 'Too many messages sent for this registration. Please start again later.', undefined, 'RESEND_LIMIT');
  if (state.lastSentAt && Date.now() - state.lastSentAt.getTime() < RESEND_COOLDOWN_MS) throw new ApiError(429, 'Please wait a few seconds before asking again.', undefined, 'RESEND_TOO_SOON');
  if (!(await allowMessage(channel, channel === 'sms' ? r.phone : r.email))) throw tooMany();
  if (channel === 'sms') return { sent: await sendOtp(r), alreadyVerified: false };
  if (r.blockedReason) {
    // Same answer as a normal resend; the address gets the notice again, never a link.
    await Registration.updateOne({ _id: r._id }, { $set: { 'emailVerification.lastSentAt': new Date() }, $inc: { 'emailVerification.sendCount': 1 } });
    return { sent: await sendNotice(r, r.blockedReason), alreadyVerified: false };
  }
  const emailToken = crypto.randomBytes(32).toString('base64url'); // the previous link stops working
  await Registration.updateOne({ _id: r._id }, { $set: { 'emailVerification.tokenHash': sha256(emailToken), 'emailVerification.lastSentAt': new Date() }, $inc: { 'emailVerification.sendCount': 1 } });
  return { sent: await sendEmailLink(r, emailToken), alreadyVerified: false };
};

/**
 * Creates the Admin account, the company and the owner membership in one transaction (only once
 * per registration). Returns the user and company; the caller starts provisioning and signs in.
 */
export const complete = async (registrationToken: string): Promise<{ user: IUser; tenant: ITenant; registrationId: Types.ObjectId; provisioned: boolean }> => {
  const r = await load(registrationToken, '+passwordHash');
  if (r.blockedReason) throw ApiError.badRequest('Verify your email and mobile number first.', 'VERIFICATION_REQUIRED');
  if (!r.emailVerification.verifiedAt || !r.phoneVerification.verifiedAt) {
    throw ApiError.badRequest('Verify your email and mobile number first.', 'VERIFICATION_REQUIRED');
  }
  const provisioned = env.PROVISIONING_MODE !== 'off';
  const result = await withTransaction(async (session) => {
    const now = new Date();
    // Only one completion per registration.
    const claimed = await Registration.findOneAndUpdate({ _id: r._id, status: 'PENDING' }, { $set: { status: 'COMPLETED', completedAt: now, expiresAt: null } }, { session });
    if (!claimed) throw duplicate('This registration was already completed.', 'REGISTRATION_ALREADY_COMPLETED');
    if (await companyWith('contact.phone', r.phone).session(session)) throw duplicate('This mobile number is already registered with Insuraa.', 'PHONE_ALREADY_REGISTERED');
    if (r.gst && (await companyWith('contact.gstNumber', r.gst.number).session(session))) throw duplicate('This GST number is already registered with Insuraa.', 'GST_ALREADY_REGISTERED');

    let user: IUser;
    if (r.existingUserId) {
      // The existing account uses its one trial now (conditional: only if still unused).
      const marked = await User.findOneAndUpdate({ _id: r.existingUserId, trialUsed: { $ne: true }, status: 'active' }, { $set: { trialUsed: true } }, { session, returnDocument: 'after' });
      if (!marked) throw duplicate('A free trial has already been used with this email.', 'TRIAL_ALREADY_USED');
      user = marked;
    } else {
      if (await User.exists({ email: r.email }).session(session)) throw duplicate('This email already has an account. Sign in and register again.', 'ACCOUNT_EXISTS');
      const created = new User({ name: r.fullName, email: r.email, phone: r.phone, password: r.passwordHash, trialUsed: true });
      created.$locals.passwordIsHash = true;
      user = await created.save({ session });
    }

    const [tenant] = await Tenant.create(
      [
        {
          name: r.companyName,
          slug: await uniqueSlug(r.companyName, session),
          ownerUserId: user._id,
          ...initialState(provisioned, now),
          origin: 'registration',
          limits: { maxUsers: env.TRIAL_MAX_USERS, maxCustomers: env.TRIAL_MAX_CUSTOMERS },
          usage: { users: 1, customers: 0 },
          contact: { phone: r.phone, gstNumber: r.gst?.number, gstVerifiedAt: r.gst?.verifiedAt ?? null, address: r.address },
          createdBy: user._id,
        },
      ],
      { session }
    );
    await Membership.create([{ userId: user._id, tenantId: tenant._id, role: TenantRole.OWNER, status: 'active', joinedAt: now }], { session });
    await Registration.updateOne({ _id: r._id }, { $set: { tenantId: tenant._id } }, { session });
    await AuditService.record({ actor: { kind: 'user', id: user._id.toString() }, action: 'registration.completed', resourceType: 'Tenant', resourceId: tenant._id.toString(), metadata: { registrationId: r._id.toString(), provisioned } }, session);
    return { user, tenant: tenant.toObject() as ITenant };
  }).catch((error) => {
    // Unique indexes close the race between two registrations for the same email/phone/GST.
    if ((error as { code?: number }).code === 11000) throw duplicate('This email, mobile number or GST number is already registered with Insuraa.', 'ALREADY_REGISTERED');
    throw error;
  });
  // Welcome email (one per registration). Without provisioning the trial is already running.
  const trialEndsAt = result.tenant.lifecycle?.trialEndsAt ?? null;
  await EmailService.send({
    template: 'registration_completed',
    to: result.user.email,
    data: { name: result.user.name, organizationName: result.tenant.name, provisioned: provisioned ? 'yes' : 'no', trialEndsOn: !provisioned && trialEndsAt ? emailDate(new Date(trialEndsAt)) : '', link: `${env.CLIENT_URL.replace(/\/+$/, '')}/login` },
    related: { type: 'Registration', id: r._id.toString() },
    tenantId: result.tenant._id,
    dedupeKey: `registration_completed:${r._id.toString()}`,
  });
  return { ...result, registrationId: r._id, provisioned };
};

/** Provisioning may start for this company because its registration was completed (and verified). */
export const isCompletedFor = async (registrationId: string, tenantId: Types.ObjectId): Promise<boolean> => {
  if (!Types.ObjectId.isValid(registrationId)) return false;
  return Boolean(await Registration.exists({ _id: registrationId, status: 'COMPLETED', tenantId }));
};

