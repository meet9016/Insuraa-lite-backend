/**
 * HTTP handlers for authentication.
 *
 * Client (tenant) authentication (/api/v1/auth): registration (start, status, verify email/phone, resend,
 * complete, pincode lookup), login (next: 'app' or 'select_tenant'), select/switch
 * tenant, refresh, logout, logout-all, sessions, me, profile, password change/reset, and the
 * invitation endpoints (preview, accept, decline).
 * Super admin authentication (/api/v1/platform/auth) is in platformAuth.controller.ts.
 *
 * The refresh token is only ever set as an httpOnly, SameSite=Strict cookie scoped to the auth
 * path (core/auth/cookies.ts); responses carry only the 15-minute access token.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../core/http/apiResponse.js';
import { TokenScope } from '../../core/auth/jwt.js';
import { setRefreshCookie, clearRefreshCookie, readRefreshCookie } from '../../core/auth/cookies.js';
import * as TenantService from '../platform/tenants/tenant.service.js';
import * as InvitationService from '../platform/invitations/invitation.service.js';
import * as SessionService from '../platform/sessions/session.service.js';
import { ApiError } from '../../core/http/apiError.js';
import { Types } from 'mongoose';
import * as AuthService from './auth.service.js';
import * as RegistrationService from '../platform/registrations/registration.service.js';
import * as PincodeService from '../platform/integrations/pincode.service.js';

const meta = (req: Request) => ({ userAgent: req.get('user-agent') ?? undefined, ip: req.ip });

const applyRefresh = (res: Response, scope: TokenScope, token: string | null) => {
  if (token) setRefreshCookie(res, scope, token);
};

/** POST /auth/login → either { next: 'app', ... } or { next: 'select_tenant', workspaces } */
export const login = async (req: Request, res: Response): Promise<void> => {
  const { result, refreshToken } = await AuthService.login(req.body, meta(req));
  setRefreshCookie(res, 'tenant', refreshToken);
  ApiResponse.success(res, result.next === 'app' ? 'Login successful' : 'Choose a workspace to continue', result);
};

export const selectTenant = async (req: Request, res: Response): Promise<void> => {
  const result = await AuthService.selectTenant(req.body.selectionToken, req.body.tenantId);
  ApiResponse.success(res, 'Workspace selected', { next: 'app', ...result });
};

export const switchTenant = async (req: Request, res: Response): Promise<void> => {
  const result = await AuthService.switchTenant(req.user!, req.body.tenantId, req.auth!.sid);
  ApiResponse.success(res, 'Workspace switched', { next: 'app', ...result });
};

export const registerStart = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Check your email and phone to verify them.', await RegistrationService.start(req.body, { ip: req.ip }));
};

export const registerStatus = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Registration status', await RegistrationService.status(req.body.registrationToken));
};

export const registerVerifyEmail = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Email verified', await RegistrationService.verifyEmail(req.body.token));
};

export const registerVerifyPhone = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Mobile number verified', await RegistrationService.verifyPhone(req.body.registrationToken, req.body.otp));
};

export const registerResend = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Sent again', await RegistrationService.resend(req.body.registrationToken, req.body.channel));
};

/** Creates the company and its Admin, starts provisioning and signs the Admin in. */
export const registerComplete = async (req: Request, res: Response): Promise<void> => {
  const { result, refreshToken } = await AuthService.completeRegistration(req.body.registrationToken, meta(req));
  setRefreshCookie(res, 'tenant', refreshToken);
  ApiResponse.created(res, 'Your company was created. Your workspace is being prepared.', { next: 'app', ...result });
};

/** City/state/country suggestions for a pincode (404 unknown, 503 lookup unavailable). */
export const pincode = async (req: Request, res: Response): Promise<void> => {
  const info = await PincodeService.lookup(String(req.params.pincode));
  if (info === 'not_found') throw new ApiError(404, 'This pincode was not found.', undefined, 'PINCODE_INVALID');
  if (info === 'unavailable') throw ApiError.serviceUnavailable('Pincode lookup is not available right now. Enter the city and state yourself.', 'PINCODE_LOOKUP_UNAVAILABLE');
  ApiResponse.success(res, 'Pincode', info);
};

export const refresh = async (req: Request, res: Response): Promise<void> => {
  try {
    const { result, newRefreshToken } = await AuthService.refresh(readRefreshCookie(req, 'tenant'), 'tenant', req.body?.tenantId);
    applyRefresh(res, 'tenant', newRefreshToken);
    ApiResponse.success(res, 'Token refreshed', result);
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 401) clearRefreshCookie(res, 'tenant');
    else {
      // Refused for this company only (e.g. 402 TRIAL_EXPIRED): if the token was rotated, the
      // browser must get the new one, or its next refresh would look like a stolen token.
      const rotated = (error as { rotatedRefreshToken?: string }).rotatedRefreshToken;
      if (rotated) applyRefresh(res, 'tenant', rotated);
    }
    throw error;
  }
};

export const logout = async (req: Request, res: Response): Promise<void> => {
  await AuthService.logout(readRefreshCookie(req, 'tenant'), 'tenant');
  clearRefreshCookie(res, 'tenant');
  ApiResponse.success(res, 'Logged out');
};

export const logoutEverywhere = async (req: Request, res: Response): Promise<void> => {
  await AuthService.logoutEverywhere(req.user!._id);
  clearRefreshCookie(res, 'tenant');
  ApiResponse.success(res, 'Logged out from all devices');
};

export const sessions = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Your devices', await SessionService.listActive(req.user!._id, req.auth!.sid));
};

export const revokeSession = async (req: Request, res: Response): Promise<void> => {
  const id = String(req.params.sessionId);
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid session id.');
  if (!(await SessionService.revoke(id, req.user!._id, 'REVOKED_BY_USER'))) throw ApiError.notFound('Session not found.');
  ApiResponse.success(res, 'Device signed out');
};

/** GET /auth/me: everything the frontend needs to render the shell. */
export const me = async (req: Request, res: Response): Promise<void> => {
  const workspaces = await AuthService.listWorkspaces(req.user!._id);
  ApiResponse.success(res, 'Current session', {
    user: req.user,
    tenant: TenantService.toPublic(req.tenant!),
    role: req.membership!.role,
    permissions: req.permissions ?? [],
    mustChangePassword: req.user!.mustChangePassword,
    workspaces,
  });
};

export const updateMe = async (req: Request, res: Response): Promise<void> => {
  const user = await AuthService.updateProfile(req.user!._id, req.body);
  ApiResponse.success(res, 'Profile updated', { user });
};

export const changePassword = async (req: Request, res: Response): Promise<void> => {
  const user = await AuthService.changePassword(req.user!._id, req.body, req.auth!.sid);
  const tokens = AuthService.accessToken(user, 'tenant', req.auth!.sid, { id: req.auth!.tid!, role: req.auth!.role! });
  ApiResponse.success(res, 'Password changed. Other devices were logged out.', { tokens });
};

export const forgotPassword = async (req: Request, res: Response): Promise<void> => {
  await AuthService.requestPasswordReset(req.body.email);
  ApiResponse.success(res, 'If an account exists for this email, a reset link has been sent.');
};

export const resetPassword = async (req: Request, res: Response): Promise<void> => {
  await AuthService.resetPassword(req.body.token, req.body.newPassword);
  ApiResponse.success(res, 'Password updated. Please sign in.');
};

// ---- invitations (public: the token is the credential) ----

export const previewInvitation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Invitation', await InvitationService.preview(req.body.token));
};

export const acceptInvitation = async (req: Request, res: Response): Promise<void> => {
  const { result, refreshToken } = await AuthService.acceptInvitation(req.body, meta(req));
  setRefreshCookie(res, 'tenant', refreshToken);
  ApiResponse.success(res, 'Invitation accepted', { next: 'app', ...result });
};

export const declineInvitation = async (req: Request, res: Response): Promise<void> => {
  await InvitationService.decline(req.body.token);
  ApiResponse.success(res, 'Invitation declined');
};
