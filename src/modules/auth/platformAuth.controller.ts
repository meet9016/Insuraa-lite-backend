/**
 * HTTP handlers for super admin authentication (/api/v1/platform/auth): login, refresh, logout,
 * me, password change. Client (tenant) authentication is in auth.controller.ts; the two never share
 * handlers. Rules live in AuthService.
 *
 * The refresh token is only ever set as an httpOnly, SameSite=Strict cookie scoped to the auth
 * path (core/auth/cookies.ts); responses carry only the 15-minute access token.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../core/http/apiResponse.js';
import { ApiError } from '../../core/http/apiError.js';
import { TokenScope } from '../../core/auth/jwt.js';
import { setRefreshCookie, clearRefreshCookie, readRefreshCookie } from '../../core/auth/cookies.js';
import * as AuthService from './auth.service.js';

const meta = (req: Request) => ({ userAgent: req.get('user-agent') ?? undefined, ip: req.ip });

const applyRefresh = (res: Response, scope: TokenScope, token: string | null) => {
  if (token) setRefreshCookie(res, scope, token);
};

export const login = async (req: Request, res: Response): Promise<void> => {
  const { user, tokens, refreshToken } = await AuthService.platformLogin(req.body, meta(req));
  setRefreshCookie(res, 'platform', refreshToken);
  ApiResponse.success(res, 'Login successful', { user, tokens });
};

export const refresh = async (req: Request, res: Response): Promise<void> => {
  try {
    const { result, newRefreshToken } = await AuthService.refresh(readRefreshCookie(req, 'platform'), 'platform');
    applyRefresh(res, 'platform', newRefreshToken);
    ApiResponse.success(res, 'Token refreshed', result);
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 401) clearRefreshCookie(res, 'platform');
    throw error;
  }
};

export const logout = async (req: Request, res: Response): Promise<void> => {
  await AuthService.logout(readRefreshCookie(req, 'platform'), 'platform');
  clearRefreshCookie(res, 'platform');
  ApiResponse.success(res, 'Logged out');
};

export const me = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Super admin profile', { user: req.user, mustChangePassword: req.user!.mustChangePassword });
};

export const changePassword = async (req: Request, res: Response): Promise<void> => {
  const user = await AuthService.changePassword(req.user!._id, req.body, req.auth!.sid);
  ApiResponse.success(res, 'Password changed', { tokens: AuthService.accessToken(user, 'platform', req.auth!.sid) });
};
