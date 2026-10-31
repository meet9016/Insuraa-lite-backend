/**
 * CSRF guard for the endpoints that act on the refresh cookie (refresh, logout).
 *
 * Requires the custom header `X-CSRF-Protection: 1`. Browsers can't add a custom header to a
 * cross-site request without a CORS preflight, and CORS (app.ts) only allows the Insuraa
 * frontends. If an Origin header is present it must also be one of those frontends. Together with
 * the SameSite=Strict cookie this blocks a third-party page from refreshing or ending a session.
 */
import { Request, Response, NextFunction } from 'express';
import { ApiError } from '../http/apiError.js';
import { allowedOrigins } from '../http/origins.js';

export const csrfGuard = (req: Request, _res: Response, next: NextFunction): void => {
  if (req.get('x-csrf-protection') !== '1') return next(ApiError.forbidden('Missing CSRF protection header.', 'CSRF_REJECTED'));
  const origin = req.get('origin');
  if (origin && !allowedOrigins().includes(origin)) return next(ApiError.forbidden('Request origin not allowed.', 'CSRF_REJECTED'));
  next();
};
