/**
 * Customer app sign-in orchestration: sessions, tokens and the active agency link.
 *
 * - Tokens: a 15-minute access token (customer scope; link-bound when an agency is active, otherwise
 *   account-level) + an opaque refresh token returned in the JSON body (the app keeps it in secure
 *   storage; no cookies). Refresh rotates it (session.service.ts, scope 'customer', mobile grace).
 * - Active link on sign-in: the last used agency if still available, else the only available one,
 *   else none (the app shows the agency picker).
 * - Refresh never fails because of an agency's state: when the requested link is no longer usable the
 *   new access token is account-level and activeLinkId is null (the app returns to the picker).
 * - Switch: re-checks that link and its agency, then issues a link-bound access token for the same session.
 */
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { durationSeconds } from '../../config/env.schema.js';
import { ApiError } from '../../core/http/apiError.js';
import { generateCustomerAccessToken } from '../../core/auth/jwt.js';
import { Tenant, ITenant } from '../platform/tenants/tenant.model.js';
import * as SessionService from '../platform/sessions/session.service.js';
import { SessionMeta } from '../platform/sessions/session.service.js';
import { CustomerAccount, CustomerAccountDocument } from '../platform/customerAccounts/customerAccount.model.js';
import { ICustomerLink } from '../platform/customerAccounts/customerLink.model.js';
import * as CustomerAccountService from '../platform/customerAccounts/customerAccount.service.js';
import * as CustomerLinkService from '../platform/customerAccounts/customerLink.service.js';
import { LinkSummary } from '../platform/customerAccounts/customerLink.service.js';
import * as CustomerInvitationService from '../platform/customerAccounts/customerInvitation.service.js';
import { InvitationRef } from '../platform/customerAccounts/customerInvitation.service.js';
import { AcceptInvitationInput, DeviceInput, LoginInput } from './customerAuth.validation.js';

export const sessionMeta = (device: DeviceInput | undefined, req: { userAgent?: string; ip?: string }): SessionMeta => ({
  userAgent: device ? `InsuraaCustomer/${device.appVersion} (${device.platform}${device.deviceName ? `; ${device.deviceName}` : ''})` : req.userAgent,
  ip: req.ip,
});

const accessFor = (account: CustomerAccountDocument, sid: string, link?: Pick<ICustomerLink, '_id' | 'tenantId' | 'customerId'> | null) =>
  generateCustomerAccessToken({
    sub: account._id.toString(),
    sid,
    sv: account.sessionVersion,
    ...(link ? { lid: link._id.toString(), tid: link.tenantId.toString(), cid: link.customerId.toString() } : {}),
  });

const accessExpiresIn = () => durationSeconds(env.JWT_EXPIRES_IN);

/** The link to enter at sign-in, or null when the customer must choose. */
const pickLink = (account: CustomerAccountDocument, links: LinkSummary[]) => {
  const usable = links.filter((l) => l.availability === 'available');
  const last = account.lastLinkId ? usable.find((l) => l.id === account.lastLinkId!.toString()) : undefined;
  return last ?? (usable.length === 1 ? usable[0] : null);
};

const linkDoc = async (accountId: Types.ObjectId, linkId: string) => CustomerLinkService.getOwned(accountId, linkId);

const signedIn = async (account: CustomerAccountDocument, sid: string, refreshToken: string) => {
  const links = await CustomerLinkService.listForAccount(account._id);
  const chosen = pickLink(account, links);
  const link = chosen ? await linkDoc(account._id, chosen.id) : null;
  if (link) await CustomerAccount.updateOne({ _id: account._id }, { $set: { lastLinkId: link._id } });
  return {
    account: CustomerAccountService.toPublic(account),
    links,
    activeLinkId: link ? link._id.toString() : null,
    tokens: { accessToken: accessFor(account, sid, link), refreshToken, accessExpiresIn: accessExpiresIn() },
  };
};

export const login = async (input: LoginInput, req: { userAgent?: string; ip?: string }) => {
  const account = await CustomerAccountService.verifyCredentials(input.identifier, input.password);
  const { session, refreshToken } = await CustomerAccountService.startSession(account, sessionMeta(input.device, req), 'login');
  return signedIn(account, session._id.toString(), refreshToken);
};

export const previewInvitation = (ref: InvitationRef) => CustomerInvitationService.preview(ref);
export const sendInvitationOtp = (ref: InvitationRef) => CustomerInvitationService.sendOtp(ref);

/** New account from an invitation: account + link, then signed in on this device in that agency. */
export const acceptInvitation = async (input: AcceptInvitationInput, req: { userAgent?: string; ip?: string }) => {
  const { account, link } = await CustomerInvitationService.acceptNew({ token: input.token, code: input.code }, { otp: input.otp, password: input.password, name: input.name, language: input.language });
  const fresh = (await CustomerAccount.findById(account._id))!;
  fresh.lastLinkId = link._id;
  await fresh.save();
  const { session, refreshToken } = await CustomerAccountService.startSession(fresh, sessionMeta(input.device, req), 'activation');
  return signedIn(fresh, session._id.toString(), refreshToken);
};

/** Signed-in account adds another agency from its invitation. */
export const linkInvitation = async (account: CustomerAccountDocument, ref: InvitationRef, otp: string) => {
  const link = await CustomerInvitationService.linkExisting(account, ref, otp);
  const links = await CustomerLinkService.listForAccount(account._id);
  return { link: links.find((l) => l.id === link._id.toString()) ?? null, links };
};

export const refresh = async (refreshToken: string, linkId?: string) => {
  const { session, newToken } = await SessionService.rotate(refreshToken, 'customer');
  const account = await CustomerAccount.findById(session.userId);
  if (!account || account.status !== 'active') {
    await SessionService.revoke(session._id, session.userId, 'ACCOUNT_INACTIVE', 'customer');
    throw ApiError.unauthorized('Your session has ended. Please sign in again.', 'SESSION_REVOKED');
  }
  let link: ICustomerLink | null = null;
  if (linkId) {
    const owned = await CustomerLinkService.getOwned(account._id, linkId).catch(() => null);
    const tenant = owned ? ((await Tenant.findById(owned.tenantId).lean()) as ITenant | null) : null;
    if (owned && CustomerLinkService.availabilityOf(tenant) === 'available') link = owned;
  }
  // Customer scope always rotates (also inside the grace window), so a new token is always returned.
  return { tokens: { accessToken: accessFor(account, session._id.toString(), link), refreshToken: newToken!, accessExpiresIn: accessExpiresIn() }, activeLinkId: link ? link._id.toString() : null };
};

export const switchLink = async (account: CustomerAccountDocument, sid: string, linkId: string) => {
  const link = await linkDoc(account._id, linkId);
  const tenant = (await Tenant.findById(link.tenantId).lean()) as ITenant | null;
  const availability = CustomerLinkService.availabilityOf(tenant);
  if (availability !== 'available') throw CustomerLinkService.agencyUnavailable(availability);
  await CustomerAccount.updateOne({ _id: account._id }, { $set: { lastLinkId: link._id } });
  return { accessToken: accessFor(account, sid, link), accessExpiresIn: accessExpiresIn(), activeLinkId: link._id.toString() };
};

export const me = async (account: CustomerAccountDocument) => ({ account: CustomerAccountService.toPublic(account), links: await CustomerLinkService.listForAccount(account._id) });

/** After a password change: a fresh access token for this device, keeping its agency binding. */
export const changePassword = async (account: CustomerAccountDocument, auth: { sessionId: string; linkId?: string }, currentPassword: string, newPassword: string) => {
  const updated = await CustomerAccountService.changePassword(account._id, currentPassword, newPassword, auth.sessionId);
  const link = auth.linkId ? await CustomerLinkService.getOwned(account._id, auth.linkId).catch(() => null) : null;
  return { accessToken: accessFor(updated, auth.sessionId, link), accessExpiresIn: accessExpiresIn() };
};
