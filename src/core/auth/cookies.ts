/**
 * The refresh-token cookie, per app: httpOnly (scripts can't read it), Secure in production,
 * SameSite=Strict, and scoped to the auth path only, so it is never sent with business API calls.
 * Requires the frontend and API to be same-site (e.g. app.example.com and api.example.com).
 */
import { CookieOptions, Request, Response } from 'express';
import { env } from '../../config/env.js';
import { TokenScope } from './jwt.js';
import * as SessionService from '../../modules/platform/sessions/session.service.js';

export const REFRESH_COOKIE: Record<TokenScope, { name: string; path: string }> = {
  tenant: { name: 'insuraa_rt', path: '/api/v1/auth' },
  platform: { name: 'insuraa_sa_rt', path: '/api/v1/platform/auth' },
};

const options = (scope: TokenScope, maxAge?: number): CookieOptions => ({
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'strict',
  path: REFRESH_COOKIE[scope].path,
  ...(maxAge !== undefined ? { maxAge } : {}),
});

export const setRefreshCookie = (res: Response, scope: TokenScope, token: string): void => {
  res.cookie(REFRESH_COOKIE[scope].name, token, options(scope, SessionService.lifetimeMs()));
};

export const clearRefreshCookie = (res: Response, scope: TokenScope): void => {
  res.clearCookie(REFRESH_COOKIE[scope].name, options(scope));
};

export const readRefreshCookie = (req: Request, scope: TokenScope): string | undefined => {
  const value = req.cookies?.[REFRESH_COOKIE[scope].name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};
