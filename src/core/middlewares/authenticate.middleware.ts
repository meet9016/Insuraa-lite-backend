/**
 * Authentication middleware.
 *
 * authenticate(scope) verifies the Bearer access token (cookies are NOT accepted for API calls,
 * so cross-site requests can't ride on a cookie), loads the user, and rejects: blocked users,
 * revoked sessions (session row revoked/expired, or sessionVersion bumped), tokens of the wrong
 * scope, and platform tokens of anyone who is neither a super admin nor Insuraa staff
 * (user.platformRole). While user.mustChangePassword is set, only routes created with
 * { allowPasswordChange: true } (change password, /me, logout, sessions) are reachable; everything
 * else gets 403 PASSWORD_CHANGE_REQUIRED.
 *
 * Platform guards:
 * - requirePlatform: super admins only (every /api/v1/platform route except the CRM).
 * - requirePlatformTeam: super admins and active staff (/api/v1/platform/crm only); the CRM
 *   service then limits staff to their assigned clients.
 */
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { ApiError } from '../http/apiError.js';
import { verifyAccessToken, TokenScope } from '../auth/jwt.js';
import { runAsPlatform } from '../context/requestContext.js';
import { User } from '../../modules/platform/users/user.model.js';
import * as SessionService from '../../modules/platform/sessions/session.service.js';

export interface AuthenticateOptions {
  /** Let users who must change their password through (password change, /me, logout). */
  allowPasswordChange?: boolean;
}

const readToken = (req: Request): string | undefined => {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
};

const tokenError = (error: unknown): ApiError => {
  if (error instanceof ApiError) return error;
  const name = (error as Error)?.name;
  if (name === 'TokenExpiredError') return ApiError.unauthorized('Token expired. Please refresh your session.', 'TOKEN_EXPIRED');
  return ApiError.unauthorized('Invalid authentication token.');
};

export const authenticate = (scope: TokenScope, options: AuthenticateOptions = {}): RequestHandler => {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const token = readToken(req);
      if (!token) throw ApiError.unauthorized('Authentication token is missing. Please log in.');

      const payload = verifyAccessToken(token);
      if (payload.scope !== scope) throw ApiError.forbidden('This token cannot be used here.', 'WRONG_TOKEN_SCOPE');

      const user = await User.findById(payload.sub);
      if (!user) throw ApiError.unauthorized('User no longer exists.');
      if (user.status !== 'active') throw ApiError.forbidden('Your account has been blocked.', 'USER_BLOCKED');
      if (user.sessionVersion !== payload.sv || !(await SessionService.isActive(payload.sid, user._id))) {
        throw ApiError.unauthorized('Session ended. Please log in again.', 'SESSION_REVOKED');
      }
      if (scope === 'platform' && !user.isSuperAdmin && !user.platformRole) throw ApiError.forbidden('Super admin access required.');
      if (user.mustChangePassword && !options.allowPasswordChange) {
        throw ApiError.forbidden('Please change your password to continue.', 'PASSWORD_CHANGE_REQUIRED');
      }

      req.user = user;
      req.auth = payload;
      next();
    } catch (error) {
      next(tokenError(error));
    }
  };
};

/** After authenticate('platform'): only a super admin goes on (staff get 403 SUPER_ADMIN_REQUIRED). */
export const requireSuperAdmin: RequestHandler = (req, _res, next) => {
  if (!req.user?.isSuperAdmin) return next(ApiError.forbidden('Super admin access required.', 'SUPER_ADMIN_REQUIRED'));
  next();
};

/** Super admin routes: authenticate, super admin only, then run everything in platform (cross-tenant) context. */
export const requirePlatform: RequestHandler[] = [authenticate('platform'), requireSuperAdmin, (_req, _res, next) => runAsPlatform(() => next())];

/** CRM routes: a super admin or Insuraa staff (scoped to their clients by the CRM service). */
export const requirePlatformTeam: RequestHandler[] = [authenticate('platform'), (_req, _res, next) => runAsPlatform(() => next())];

/** Platform routes reachable while a password change is pending (/me, change password); super admins and staff. */
export const requirePlatformAllowPasswordChange: RequestHandler[] = [
  authenticate('platform', { allowPasswordChange: true }),
  (_req, _res, next) => runAsPlatform(() => next()),
];
