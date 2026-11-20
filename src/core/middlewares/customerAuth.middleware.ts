/**
 * Customer app authentication (Insuraa Customer, /api/v1/customer).
 *
 * authenticateCustomer(): verifies the Bearer token as a CUSTOMER token (verifyCustomerToken; staff,
 * platform, selection and portal tokens are refused with 403 WRONG_TOKEN_SCOPE), loads the
 * CustomerAccount and refuses: missing / inactive accounts, a changed sessionVersion and a revoked or
 * expired customer session. Sets req.customerAccount and req.customerAuth. Account-level tokens are
 * enough here (/auth/*, /me); agency data needs customerContext().
 *
 * customerContext(): authenticateCustomer + the link the token is bound to, checked on EVERY request:
 *   1. the token carries lid / tid / cid (else 403 LINK_REQUIRED);
 *   2. the CustomerLink {lid, this account, tid, cid} is still active (else 404 LINK_NOT_FOUND);
 *   3. THAT agency is available now (customerLink.service availabilityOf; else AGENCY_UNAVAILABLE —
 *      other agencies of the same account are not affected);
 *   4. the agency's Customer record still exists (else the link is revoked and 404 LINK_NOT_FOUND);
 *   5. the request runs in that agency's context { tenantId, models, customer } — the tenant comes
 *      only from the verified token + link, never from the body, query or headers.
 */
import { Request, Response, NextFunction, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { ApiError } from '../http/apiError.js';
import { verifyCustomerToken, CustomerAccessPayload } from '../auth/jwt.js';
import { runWithContext } from '../context/requestContext.js';
import { resolveModels } from './tenantContext.middleware.js';
import { CustomerAccount } from '../../modules/platform/customerAccounts/customerAccount.model.js';
import { CustomerLink } from '../../modules/platform/customerAccounts/customerLink.model.js';
import { Tenant, ITenant } from '../../modules/platform/tenants/tenant.model.js';
import * as CustomerLinkService from '../../modules/platform/customerAccounts/customerLink.service.js';
import * as SessionService from '../../modules/platform/sessions/session.service.js';

const readToken = (req: Request) => {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
};

const tokenError = (token: string, error: unknown): ApiError => {
  if ((error as Error)?.name === 'TokenExpiredError') return ApiError.unauthorized('Your session expired. Please refresh.', 'TOKEN_EXPIRED');
  const decoded = jwt.decode(token) as { scope?: string } | null;
  if (decoded?.scope && decoded.scope !== 'customer') return ApiError.forbidden('This token cannot be used here.', 'WRONG_TOKEN_SCOPE');
  return ApiError.unauthorized('Invalid authentication token.', 'TOKEN_INVALID');
};

const sessionEnded = () => ApiError.unauthorized('Your session has ended. Please sign in again.', 'SESSION_REVOKED');
const linkNotFound = () => new ApiError(404, 'This agency is no longer linked to your account.', undefined, 'LINK_NOT_FOUND');

export const authenticateCustomer = (): RequestHandler => async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const token = readToken(req);
    if (!token) throw ApiError.unauthorized('Authentication token is missing. Please sign in.', 'TOKEN_MISSING');
    let payload: CustomerAccessPayload;
    try {
      payload = verifyCustomerToken(token);
    } catch (error) {
      throw tokenError(token, error);
    }
    if (!Types.ObjectId.isValid(payload.sub)) throw sessionEnded();
    const account = await CustomerAccount.findById(payload.sub);
    if (!account || account.status === 'deleted') throw sessionEnded();
    if (account.status !== 'active') throw ApiError.forbidden('This account is not active. Please contact support.', 'ACCOUNT_DISABLED');
    if (account.sessionVersion !== payload.sv || !(await SessionService.isActive(payload.sid, account._id, 'customer'))) throw sessionEnded();
    req.customerAccount = account;
    req.customerAuth = { accountId: account._id, sessionId: payload.sid, linkId: payload.lid, tenantId: payload.tid, customerId: payload.cid };
    next();
  } catch (error) {
    next(error);
  }
};

const loadLink: RequestHandler = async (req, _res, next) => {
  try {
    const auth = req.customerAuth!;
    if (!auth.linkId || !auth.tenantId || !auth.customerId) throw ApiError.forbidden('Choose an agency first.', 'LINK_REQUIRED');
    if (![auth.linkId, auth.tenantId, auth.customerId].every((id) => Types.ObjectId.isValid(id))) throw linkNotFound();
    const link = await CustomerLink.findOne({ _id: auth.linkId, accountId: auth.accountId, tenantId: auth.tenantId, customerId: auth.customerId, status: 'active' }).lean();
    if (!link) throw linkNotFound();
    const tenant = (await Tenant.findById(link.tenantId).lean()) as ITenant | null;
    const availability = CustomerLinkService.availabilityOf(tenant);
    if (availability !== 'available') throw CustomerLinkService.agencyUnavailable(availability);
    const models = await resolveModels(tenant!).catch(() => {
      throw CustomerLinkService.agencyUnavailable('preparing');
    });
    const customer = { accountId: auth.accountId, customerId: link.customerId, linkId: link._id };
    runWithContext({ tenantId: link.tenantId, models, permissions: [], customer }, () => {
      models.Customer.exists({ _id: link.customerId }).then(async (exists) => {
        if (!exists) {
          await CustomerLinkService.revokeForCustomer(link.tenantId, link.customerId, 'CUSTOMER_DELETED', { kind: 'system' });
          return next(linkNotFound());
        }
        CustomerLinkService.touch(link._id);
        next();
      }, next);
    });
  } catch (error) {
    next(error);
  }
};

/** Every agency-data route of the customer app. */
export const customerContext = (): RequestHandler[] => [authenticateCustomer(), loadLink];
