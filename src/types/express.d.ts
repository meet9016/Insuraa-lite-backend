/**
 * Adds the fields set by the auth and tenant middlewares to Express's Request type:
 * req.user, req.auth (token payload), req.tenant and req.membership.
 */
import { IUser } from '../modules/platform/users/user.model.js';
import { ITenant } from '../modules/platform/tenants/tenant.model.js';
import { IMembership } from '../modules/platform/memberships/membership.model.js';
import { AccessPayload } from '../core/auth/jwt.js';
import { CustomerAccountDocument } from '../modules/platform/customerAccounts/customerAccount.model.js';
import { Types } from 'mongoose';

declare global {
  namespace Express {
    interface Request {
      user?: IUser;
      auth?: AccessPayload;
      /** Set by tenantContext on /app routes. */
      tenant?: ITenant;
      membership?: IMembership;
      /** Effective permissions in the current tenant (set by tenantContext). */
      permissions?: string[];
      /** Customer app (customerAuth.middleware.ts): the signed-in customer account. */
      customerAccount?: CustomerAccountDocument;
      /** Customer app: the verified token's session and, for link-bound tokens, its agency link (unchecked until customerContext). */
      customerAuth?: { accountId: Types.ObjectId; sessionId: string; linkId?: string; tenantId?: string; customerId?: string };
    }
  }
}

export {};
