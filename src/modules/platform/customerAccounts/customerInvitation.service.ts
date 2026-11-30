/**
 * Customer app invitations: the ONLY way a customer account gets linked to an agency's customer record.
 *
 * Staff (customers.appInvite, only for customers they can see — customerAccess.ts):
 *   create   -> the destination is the Customer record's full email (masked / missing: refused);
 *               a new invitation revokes the customer's pending one; refused while the record already
 *               has an active link. The link token and code go only into the email.
 *   revoke, listForCustomer, revokePendingFor (customer deleted / merged / tenant deleted).
 * Invitee (public; the token or code identifies the invitation, the email OTP proves the destination):
 *   preview  -> agency name, masked destination, whether an account already uses that email.
 *   sendOtp  -> 6-digit code to the invited destination (cooldown 60 s, at most 5 codes).
 *   acceptNew      -> new CustomerAccount (email verified) + CustomerLink + invitation ACCEPTED, in ONE
 *                     platform transaction. Refused with ACCOUNT_EXISTS_SIGN_IN when the email already
 *                     belongs to an account (that person signs in and uses linkExisting).
 *   linkExisting   -> signed-in account whose VERIFIED email equals the destination: CustomerLink only.
 * Never creates, copies or changes the agency's Customer record (it is only read, to check it exists).
 * Every OTP check counts an attempt atomically; 5 wrong codes void the invitation.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { withTransaction } from '../../../core/db/transaction.js';
import { parseEmail } from '../../../core/validation/contact.js';
import { assertCustomerAccess } from '../../tenant/customers/customerAccess.js';
import * as EmailService from '../email/email.service.js';
import * as AuditService from '../audit/audit.service.js';
import { Tenant, ITenant } from '../tenants/tenant.model.js';
import { Membership } from '../memberships/membership.model.js';
import { CustomerAccount, CustomerAccountDocument, CustomerLanguage } from './customerAccount.model.js';
import { CustomerLink, ICustomerLink } from './customerLink.model.js';
import { CustomerInvitation, ICustomerInvitation } from './customerInvitation.model.js';
import * as CustomerLinkService from './customerLink.service.js';
import { inAgency } from './agencyContext.js';
import { emailHint, formatCode, newInvitationCode, newLinkToken, newOtp, normalizeCode, otpHash, sameHash, sha256, OTP_MAX_ATTEMPTS, OTP_MAX_SENDS, OTP_RESEND_COOLDOWN_MS, OTP_TTL_MS } from './customerSecrets.js';

export interface InvitationRef {
  token?: string;
  code?: string;
}

const LIVE_ACCOUNT = { $in: ['active', 'locked', 'deletion_pending'] };
/** Whether a live (not deleted) account already signs in with this email. */
const accountWithEmail = (email: string) => CustomerAccount.exists({ email, status: LIVE_ACCOUNT } as Record<string, unknown>);

const invalid = () => new ApiError(410, 'This invitation is no longer valid. Ask your agency to send a new one.', undefined, 'INVITATION_INVALID');

const audit = (actor: { kind: 'user' | 'customer' | 'system'; id?: string | null }, action: string, resourceType: 'CustomerInvitation' | 'CustomerAccount' | 'CustomerLink', resourceId: string, metadata: Record<string, unknown> = {}) =>
  AuditService.record({ actor, action, resourceType, resourceId, metadata }).catch(() => undefined);

const linkUrl = (token: string) => `${(env.CUSTOMER_APP_LINK_BASE ?? env.CLIENT_URL).replace(/\/+$/, '')}/app-invite/${token}`;

const LOCALES: Record<CustomerLanguage, string> = { en: 'en-IN', gu: 'gu-IN', hi: 'hi-IN' };
const dateIn = (d: Date, lang: CustomerLanguage) => d.toLocaleDateString(LOCALES[lang], { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

EmailService.onDeliveryResult('CustomerInvitation', async ({ relatedId, jobId, status }) => {
  if (relatedId && Types.ObjectId.isValid(relatedId)) await CustomerInvitation.updateOne({ _id: relatedId, deliveryJobId: new Types.ObjectId(jobId) }, { $set: { deliveryStatus: status } });
});

const effectiveStatus = (inv: Pick<ICustomerInvitation, 'status' | 'expiresAt'>) => (inv.status === 'PENDING' && inv.expiresAt.getTime() <= Date.now() ? 'EXPIRED' : inv.status);

export const shape = (inv: ICustomerInvitation) => ({
  id: inv._id.toString(),
  channel: inv.channel,
  destinationHint: inv.destinationHint,
  language: inv.language,
  status: effectiveStatus(inv),
  expiresAt: inv.expiresAt,
  deliveryStatus: inv.deliveryStatus,
  invitedBy: inv.invitedBy.toString(),
  createdAt: inv.createdAt,
  acceptedAt: inv.acceptedAt ?? null,
  revokedAt: inv.revokedAt ?? null,
});

const isDuplicate = (e: unknown, field?: string) => (e as { code?: number })?.code === 11000 && (!field || JSON.stringify((e as { keyPattern?: unknown }).keyPattern ?? {}).includes(field));

// ---------- staff (inside the agency's request context) ----------

/** The full, usable email of a Customer record, or null (missing or masked, e.g. read from a PDF). */
export const invitableEmail = (email?: string | null) => parseEmail(email)?.email ?? null;

export const create = async (customerId: string, input: { language: CustomerLanguage }, actorId: Types.ObjectId) => {
  if (!Types.ObjectId.isValid(customerId)) throw ApiError.notFound('Customer not found');
  await assertCustomerAccess(customerId);
  const tenantId = getTenantId()!;
  const customer = await tenantModels().Customer.findById(customerId).select('name email').lean();
  if (!customer) throw ApiError.notFound('Customer not found');
  const email = invitableEmail(customer.email);
  if (!email) throw new ApiError(422, "Add the customer's full email address before inviting them to the app.", undefined, 'CUSTOMER_EMAIL_REQUIRED');
  if (await CustomerLinkService.activeFor(tenantId, customer._id)) throw ApiError.conflict('This customer already uses the app. Revoke their access first to invite again.', 'ALREADY_LINKED');
  const tenant = await Tenant.findById(tenantId).select('name').lean();

  const token = newLinkToken();
  const code = newInvitationCode();
  const now = new Date();
  await CustomerInvitation.updateMany({ tenantId, customerId: customer._id, status: 'PENDING' }, { $set: { status: 'REVOKED', revokedAt: now, revokedBy: actorId } });
  let inv;
  try {
    inv = await CustomerInvitation.create({
      tenantId,
      customerId: customer._id,
      channel: 'email',
      destination: email,
      destinationHint: emailHint(email),
      language: input.language,
      tokenHash: sha256(token),
      codeHash: sha256(code),
      expiresAt: new Date(now.getTime() + env.CUSTOMER_INVITE_TTL_HOURS * 3600_000),
      invitedBy: actorId,
    });
  } catch (e) {
    if (isDuplicate(e)) throw ApiError.conflict('An invitation was just sent to this customer. Try again in a moment.', 'INVITATION_IN_PROGRESS');
    throw e;
  }
  // Job id + QUEUED stored first; the final SENT/FAILED comes from send() or the listener below.
  const jobId = EmailService.newJobId();
  await CustomerInvitation.updateOne({ _id: inv._id }, { $set: { deliveryJobId: jobId, deliveryStatus: 'QUEUED' } });
  const result = await EmailService.send({
    jobId,
    template: 'customer_invitation',
    to: email,
    data: { language: input.language, agencyName: tenant?.name ?? '', code: formatCode(code), expiresOn: dateIn(inv.expiresAt, input.language), link: linkUrl(token) },
    related: { type: 'CustomerInvitation', id: inv._id.toString() },
    tenantId,
  });
  const deliveryStatus = EmailService.deliveryStatusOf(result);
  if (deliveryStatus !== 'QUEUED') await CustomerInvitation.updateOne({ _id: inv._id, deliveryJobId: jobId }, { $set: { deliveryStatus } });
  await audit({ kind: 'user', id: actorId.toString() }, 'customer.invitation.created', 'CustomerInvitation', inv._id.toString(), { tenantId: tenantId.toString(), customerId, delivered: result.accepted });
  return shape({ ...inv.toObject({ transform: false }), deliveryStatus } as ICustomerInvitation);
};

export const listForCustomer = async (tenantId: Types.ObjectId, customerId: Types.ObjectId) =>
  (await CustomerInvitation.find({ tenantId, customerId }).sort({ createdAt: -1 }).limit(10).lean()).map(shape);

export const revoke = async (tenantId: Types.ObjectId, customerId: string, invitationId: string, actorId: Types.ObjectId) => {
  if (!Types.ObjectId.isValid(invitationId) || !Types.ObjectId.isValid(customerId)) throw ApiError.notFound('Invitation not found');
  await assertCustomerAccess(customerId);
  const inv = await CustomerInvitation.findOneAndUpdate(
    { _id: invitationId, tenantId, customerId, status: 'PENDING' },
    { $set: { status: 'REVOKED', revokedAt: new Date(), revokedBy: actorId } },
    { returnDocument: 'after' }
  ).lean();
  if (!inv) throw ApiError.notFound('Invitation not found');
  await audit({ kind: 'user', id: actorId.toString() }, 'customer.invitation.revoked', 'CustomerInvitation', inv._id.toString(), { tenantId: tenantId.toString() });
  return shape(inv);
};

/** Customer deleted / merged / tenant deleted: their pending invitations stop working. */
export const revokePendingFor = (filter: { tenantId: Types.ObjectId | string; customerId?: Types.ObjectId | string }, actorId?: Types.ObjectId | null) =>
  CustomerInvitation.updateMany({ ...filter, status: 'PENDING' }, { $set: { status: 'REVOKED', revokedAt: new Date(), revokedBy: actorId ?? null } });

// ---------- invitee (public) ----------

const findPending = async (ref: InvitationRef) => {
  const filter: Record<string, unknown> | null = ref.token ? { tokenHash: sha256(ref.token) } : ref.code ? { codeHash: sha256(normalizeCode(ref.code)), status: 'PENDING' } : null;
  if (!filter) throw invalid();
  const inv = await CustomerInvitation.findOne(filter).select('+otpHash');
  if (!inv || inv.status !== 'PENDING') throw invalid();
  if (inv.expiresAt.getTime() <= Date.now()) {
    await CustomerInvitation.updateOne({ _id: inv._id, status: 'PENDING' }, { $set: { status: 'EXPIRED' } });
    throw invalid();
  }
  const tenant = (await Tenant.findById(inv.tenantId).lean()) as ITenant | null;
  if (CustomerLinkService.availabilityOf(tenant) === 'closed') throw invalid();
  return { inv, tenant: tenant! };
};

export const preview = async (ref: InvitationRef) => {
  const { inv, tenant } = await findPending(ref);
  const accountExists = Boolean(await accountWithEmail(inv.destination));
  return { agencyName: tenant.name, channel: inv.channel, destinationHint: inv.destinationHint, language: inv.language, expiresAt: inv.expiresAt, accountExists };
};

export const sendOtp = async (ref: InvitationRef) => {
  const { inv, tenant } = await findPending(ref);
  const now = new Date();
  const code = newOtp();
  const updated = await CustomerInvitation.findOneAndUpdate(
    { _id: inv._id, status: 'PENDING', otpSentCount: { $lt: OTP_MAX_SENDS }, $or: [{ otpLastSentAt: null }, { otpLastSentAt: { $lte: new Date(now.getTime() - OTP_RESEND_COOLDOWN_MS) } }] },
    { $set: { otpHash: otpHash(inv._id, code), otpExpiresAt: new Date(now.getTime() + OTP_TTL_MS), otpAttempts: 0, otpLastSentAt: now }, $inc: { otpSentCount: 1 } },
    { returnDocument: 'after' }
  ).lean();
  if (!updated) {
    if (inv.otpSentCount >= OTP_MAX_SENDS) throw new ApiError(429, 'Too many codes were sent for this invitation. Ask your agency for a new invitation.', undefined, 'OTP_SEND_LIMIT');
    const wait = Math.max(1, Math.ceil(((inv.otpLastSentAt?.getTime() ?? 0) + OTP_RESEND_COOLDOWN_MS - now.getTime()) / 1000));
    throw new ApiError(429, `Please wait ${wait} seconds before asking for a new code.`, { retryAfterSec: wait }, 'OTP_RESEND_TOO_SOON');
  }
  const sent = await EmailService.send({ template: 'customer_otp', to: inv.destination, data: { language: inv.language, otp: code, agencyName: tenant.name }, related: { type: 'CustomerInvitation', id: inv._id.toString() }, tenantId: inv.tenantId });
  if (!sent.accepted) {
    // Never claim a code was sent when it wasn't; this attempt doesn't count against the limits.
    await CustomerInvitation.updateOne({ _id: inv._id, otpLastSentAt: now }, { $set: { otpLastSentAt: inv.otpLastSentAt ?? null, otpHash: null, otpExpiresAt: null }, $inc: { otpSentCount: -1 } });
    throw ApiError.serviceUnavailable('We could not send the code right now. Please try again in a few minutes.', 'EMAIL_UNAVAILABLE');
  }
  return { sentTo: inv.destinationHint, resendAfterSec: OTP_RESEND_COOLDOWN_MS / 1000, expiresInSec: OTP_TTL_MS / 1000 };
};

/** Checks (and consumes) the invitation's OTP. Every check counts; the 5th wrong code voids it. */
const verifyOtp = async (inv: { _id: Types.ObjectId }, otp: string) => {
  const counted = await CustomerInvitation.findOneAndUpdate({ _id: inv._id, status: 'PENDING', otpAttempts: { $lt: OTP_MAX_ATTEMPTS } }, { $inc: { otpAttempts: 1 } }, { returnDocument: 'after' }).select('+otpHash');
  if (!counted) throw invalid();
  if (!counted.otpHash || !counted.otpExpiresAt || counted.otpExpiresAt.getTime() <= Date.now()) {
    throw ApiError.badRequest('This code has expired. Ask for a new one.', 'OTP_EXPIRED');
  }
  if (!sameHash(counted.otpHash, otpHash(counted._id, otp))) {
    const left = OTP_MAX_ATTEMPTS - counted.otpAttempts;
    if (left <= 0) {
      await CustomerInvitation.updateOne({ _id: counted._id, status: 'PENDING' }, { $set: { status: 'EXPIRED', otpHash: null } });
      await audit({ kind: 'system', id: 'customer-invitations' }, 'customer.invitation.otp_locked', 'CustomerInvitation', counted._id.toString());
      throw invalid();
    }
    throw new ApiError(400, `That code is not correct. ${left} attempt(s) left.`, { attemptsLeft: left }, 'OTP_INVALID');
  }
  await CustomerInvitation.updateOne({ _id: counted._id }, { $set: { otpHash: null } });
};

/** The agency's customer record still exists and the inviter is still an active member. */
const assertStillValid = async (inv: ICustomerInvitation, tenant: ITenant) => {
  const [exists, inviter] = await Promise.all([
    inAgency(tenant, async () => Boolean(await tenantModels().Customer.exists({ _id: inv.customerId }))),
    Membership.exists({ userId: inv.invitedBy, tenantId: inv.tenantId, status: 'active' }),
  ]);
  if (!exists || !inviter) {
    await CustomerInvitation.updateOne({ _id: inv._id, status: 'PENDING' }, { $set: { status: 'REVOKED', revokedAt: new Date() } });
    throw invalid();
  }
};

const markAccepted = async (invId: Types.ObjectId, accountId: Types.ObjectId, session: import('mongoose').ClientSession) => {
  const res = await CustomerInvitation.updateOne({ _id: invId, status: 'PENDING' }, { $set: { status: 'ACCEPTED', acceptedAt: new Date(), acceptedAccountId: accountId, otpHash: null } }, { session });
  if (res.modifiedCount !== 1) throw invalid();
};

export interface AcceptNewInput {
  otp: string;
  password: string;
  name: string;
  language: CustomerLanguage;
}

export const acceptNew = async (ref: InvitationRef, input: AcceptNewInput): Promise<{ account: CustomerAccountDocument; link: ICustomerLink }> => {
  const { inv, tenant } = await findPending(ref);
  if (await accountWithEmail(inv.destination)) {
    throw ApiError.conflict('You already have an Insuraa Customer account. Sign in to add this agency.', 'ACCOUNT_EXISTS_SIGN_IN');
  }
  await verifyOtp(inv, input.otp);
  await assertStillValid(inv, tenant);
  try {
    const result = await withTransaction(async (session) => {
      const now = new Date();
      const account = new CustomerAccount({ name: input.name, email: inv.destination, emailVerifiedAt: now, password: input.password, preferredLanguage: input.language });
      await account.save({ session });
      const [link] = await CustomerLink.create([{ accountId: account._id, tenantId: inv.tenantId, customerId: inv.customerId, invitationId: inv._id, linkedAt: now }], { session });
      await markAccepted(inv._id, account._id, session);
      return { account, link: link.toObject() as ICustomerLink };
    });
    await audit({ kind: 'customer', id: result.account._id.toString() }, 'customer.invitation.accepted', 'CustomerInvitation', inv._id.toString(), { tenantId: inv.tenantId.toString(), newAccount: true });
    await audit({ kind: 'customer', id: result.account._id.toString() }, 'customer.link.created', 'CustomerLink', result.link._id.toString(), { tenantId: inv.tenantId.toString() });
    await EmailService.send({
      template: 'customer_account_activated',
      to: inv.destination,
      data: { language: input.language, name: input.name, agencyName: tenant.name },
      related: { type: 'CustomerAccount', id: result.account._id.toString() },
      tenantId: inv.tenantId,
      dedupeKey: `customer_account_activated:${result.account._id.toString()}`,
    });
    return result;
  } catch (e) {
    if (isDuplicate(e, 'email')) throw ApiError.conflict('You already have an Insuraa Customer account. Sign in to add this agency.', 'ACCOUNT_EXISTS_SIGN_IN');
    if (isDuplicate(e, 'customerId')) throw ApiError.conflict('This customer record is already linked to an account.', 'ALREADY_LINKED');
    throw e;
  }
};

export const linkExisting = async (account: CustomerAccountDocument, ref: InvitationRef, otp: string): Promise<ICustomerLink> => {
  const { inv, tenant } = await findPending(ref);
  if (!account.email || !account.emailVerifiedAt || account.email !== inv.destination) {
    throw ApiError.forbidden('This invitation was sent to a different email address than the one on your account.', 'INVITATION_DESTINATION_MISMATCH');
  }
  if (await CustomerLink.exists({ accountId: account._id, tenantId: inv.tenantId, status: 'active' })) {
    throw ApiError.conflict('This agency is already linked to your account.', 'ALREADY_LINKED');
  }
  await verifyOtp(inv, otp);
  await assertStillValid(inv, tenant);
  try {
    const link = await withTransaction(async (session) => {
      const [created] = await CustomerLink.create([{ accountId: account._id, tenantId: inv.tenantId, customerId: inv.customerId, invitationId: inv._id, linkedAt: new Date() }], { session });
      await markAccepted(inv._id, account._id, session);
      return created.toObject() as ICustomerLink;
    });
    await audit({ kind: 'customer', id: account._id.toString() }, 'customer.invitation.accepted', 'CustomerInvitation', inv._id.toString(), { tenantId: inv.tenantId.toString(), newAccount: false });
    await audit({ kind: 'customer', id: account._id.toString() }, 'customer.link.created', 'CustomerLink', link._id.toString(), { tenantId: inv.tenantId.toString() });
    await EmailService.send({
      template: 'customer_agency_linked',
      to: inv.destination,
      data: { language: account.preferredLanguage, agencyName: tenant.name },
      related: { type: 'CustomerLink', id: link._id.toString() },
      tenantId: inv.tenantId,
      dedupeKey: `customer_agency_linked:${link._id.toString()}`,
    });
    return link;
  } catch (e) {
    if (isDuplicate(e)) throw ApiError.conflict('This agency is already linked to an account.', 'ALREADY_LINKED');
    throw e;
  }
};
