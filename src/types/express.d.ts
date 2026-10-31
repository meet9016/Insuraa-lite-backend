/**
 * Adds the fields set by the auth and tenant middlewares to Express's Request type:
 * req.user, req.auth (token payload), req.tenant and req.membership.
 */
import { IUser } from '../modules/platform/users/user.model.js';
import { ITenant } from '../modules/platform/tenants/tenant.model.js';
import { IMembership } from '../modules/platform/memberships/membership.model.js';
import { AccessPayload } from '../core/auth/jwt.js';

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
    }
  }
}

export {};
