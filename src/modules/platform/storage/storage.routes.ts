/**
 * Google Drive storage routes.
 *
 * Agency settings, mounted at /api/v1/app/storage (tenant token + tenantContext; storage.manage):
 *   GET  /google-drive              connection, storage use, documents in Drive / waiting / failed
 *   POST /google-drive/connect      Google's consent URL; sets the browser cookie for the callback
 *   POST /google-drive/disconnect   revoke, delete the stored token, cancel copies not yet made
 *   POST /google-drive/refresh      read the storage use from Google now
 *   POST /google-drive/retry        queue failed copies again
 *
 * Google's redirect, mounted at /api/v1/storage (no Insuraa session: the browser comes from Google):
 *   GET  /google-drive/callback     -> redirect to <CLIENT_URL>/settings?drive=connected | drive=error&reason=CODE
 * The callback's protection is the single-use state (hashed, 10 minutes, bound to the agency and the
 * admin) PLUS the httpOnly cookie set by /connect in the same browser (SameSite=Lax, only sent to this
 * path), so a consent link opened by someone else cannot attach their Google account to an agency.
 * Responses never contain tokens, codes, Drive file ids or folder ids.
 */
import { CookieOptions, NextFunction, Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import { DriveError } from './googleDrive/driveErrors.js';
import { STATE_TTL_MS } from './googleDrive/driveOAuth.js';
import * as StorageAccounts from './storageAccount.service.js';

export const DRIVE_BROWSER_COOKIE = 'insuraa_gd';
export const DRIVE_CALLBACK_PATH = '/api/v1/storage/google-drive';

const cookieOptions = (maxAge?: number): CookieOptions => ({
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax', // sent on the top-level redirect from Google, never on cross-site subrequests
  path: DRIVE_CALLBACK_PATH,
  ...(maxAge !== undefined ? { maxAge } : {}),
});

const HTTP_STATUS: Partial<Record<string, number>> = {
  DRIVE_DISABLED: 503,
  DRIVE_COMPLIANCE_PENDING: 503,
  DRIVE_MISCONFIGURED: 503,
  DRIVE_ACCOUNT_NOT_CONNECTED: 409,
  DRIVE_ACCESS_REVOKED: 409,
  DRIVE_STORAGE_FULL: 409,
  DRIVE_TENANT_MISMATCH: 404,
};

/** DriveErrors become API errors with their code (fixed messages; nothing secret in them). */
const drive = (fn: (req: Request, res: Response) => Promise<void>) =>
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof DriveError) return next(new ApiError(HTTP_STATUS[error.code] ?? (error.retryable ? 503 : 400), error.message, undefined, error.code));
      next(error);
    }
  });

const userId = (req: Request) => new Types.ObjectId(req.auth!.sub);

const settings = Router();
settings.use(requirePermission('storage.manage'));
settings.get('/google-drive', drive(async (_req, res) => {
  ApiResponse.success(res, 'Google Drive storage', await StorageAccounts.status());
}));
settings.post('/google-drive/connect', drive(async (req, res) => {
  const { url, expiresAt, browser } = await StorageAccounts.startConnect(userId(req));
  res.cookie(DRIVE_BROWSER_COOKIE, browser, cookieOptions(STATE_TTL_MS));
  ApiResponse.success(res, 'Continue on Google', { url, expiresAt });
}));
settings.post('/google-drive/disconnect', drive(async (req, res) => {
  await StorageAccounts.disconnect(userId(req));
  ApiResponse.success(res, 'Google Drive disconnected', await StorageAccounts.status());
}));
settings.post('/google-drive/refresh', drive(async (_req, res) => {
  ApiResponse.success(res, 'Storage checked', await StorageAccounts.refreshMine());
}));
settings.post('/google-drive/retry', drive(async (req, res) => {
  const { queued } = await StorageAccounts.retryFailed(userId(req));
  ApiResponse.success(res, queued ? `${queued} document(s) will be copied again` : 'Nothing to try again', await StorageAccounts.status());
}));
export const storageSettingsRoutes = settings;

const callback = Router();
callback.get('/google-drive/callback', asyncHandler(async (req: Request, res: Response) => {
  const browser = req.cookies?.[DRIVE_BROWSER_COOKIE];
  res.clearCookie(DRIVE_BROWSER_COOKIE, cookieOptions());
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  const target = new URL('/settings', env.CLIENT_URL);
  try {
    const outcome = await StorageAccounts.finishConnect({ state: req.query.state, code: req.query.code, error: req.query.error }, browser);
    if (outcome.ok) target.searchParams.set('drive', 'connected');
    else {
      target.searchParams.set('drive', 'error');
      target.searchParams.set('reason', /^[A-Z_]{1,60}$/.test(outcome.code) ? outcome.code : 'DRIVE_OAUTH_FAILED');
    }
  } catch {
    target.searchParams.set('drive', 'error');
    target.searchParams.set('reason', 'DRIVE_OAUTH_FAILED');
  }
  res.redirect(303, target.toString());
}));
export const storageCallbackRoutes = callback;
