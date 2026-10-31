/**
 * HTTP handlers for authentication.
 *
 * AuthController (/api/v1/auth): registration (start, status, verify email/phone, resend,
 * complete, pincode lookup), login (next: 'app' or 'select_tenant'), select/switch
 * tenant, refresh, logout, logout-all, sessions, me, profile, password change/reset, and the
 * invitation endpoints (preview, accept, decline).
 * PlatformAuthController (/api/v1/platform/auth): super admin login, refresh, logout, me, password.
 *
 * The refresh token is only ever set as an httpOnly, SameSite=Strict cookie scoped to the auth
 * path (core/auth/cookies.ts); responses carry only the 15-minute access token.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../core/http/apiResponse.js';
import { TokenScope } from '../../core/auth/jwt.js';
import { setRefreshCookie, clearRefreshCookie, readRefreshCookie } from '../../core/auth/cookies.js';
import { TenantService } from '../platform/tenants/tenant.service.js';
import { InvitationService } from '../platform/invitations/invitation.service.js';
import { SessionService } from '../platform/sessions/session.service.js';
import { ApiError } from '../../core/http/apiError.js';
import { Types } from 'mongoose';
import { AuthService } from './auth.service.js';
import { RegistrationService } from '../platform/registrations/registration.service.js';
import { PincodeService } from '../platform/integrations/pincode.service.js';

const meta = (req: Request) => ({ userAgent: req.get('user-agent') ?? undefined, ip: req.ip });

const applyRefresh = (res: Response, scope: TokenScope, token: string | null) => {
  if (token) setRefreshCookie(res, scope, token);
};

export class AuthController {
  /** POST /auth/login → either { next: 'app', ... } or { next: 'select_tenant', workspaces } */
  static login = async (req: Request, res: Response): Promise<void> => {
    const { result, refreshToken } = await AuthService.login(req.body, meta(req));
    setRefreshCookie(res, 'tenant', refreshToken);
    ApiResponse.success(res, result.next === 'app' ? 'Login successful' : 'Choose a workspace to continue', result);
  };

  static selectTenant = async (req: Request, res: Response): Promise<void> => {
    const result = await AuthService.selectTenant(req.body.selectionToken, req.body.tenantId);
    ApiResponse.success(res, 'Workspace selected', { next: 'app', ...result });
  };

  static switchTenant = async (req: Request, res: Response): Promise<void> => {
    const result = await AuthService.switchTenant(req.user!, req.body.tenantId, req.auth!.sid);
    ApiResponse.success(res, 'Workspace switched', { next: 'app', ...result });
  };

  static registerStart = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.created(res, 'Check your email and phone to verify them.', await RegistrationService.start(req.body, { ip: req.ip }));
  };

  static registerStatus = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Registration status', await RegistrationService.status(req.body.registrationToken));
  };

  static registerVerifyEmail = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Email verified', await RegistrationService.verifyEmail(req.body.token));
  };

  static registerVerifyPhone = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Mobile number verified', await RegistrationService.verifyPhone(req.body.registrationToken, req.body.otp));
  };

  static registerResend = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Sent again', await RegistrationService.resend(req.body.registrationToken, req.body.channel));
  };

  /** Creates the company and its Admin, starts provisioning and signs the Admin in. */
  static registerComplete = async (req: Request, res: Response): Promise<void> => {
    const { result, refreshToken } = await AuthService.completeRegistration(req.body.registrationToken, meta(req));
    setRefreshCookie(res, 'tenant', refreshToken);
    ApiResponse.created(res, 'Your company was created. Your workspace is being prepared.', { next: 'app', ...result });
  };

  /** City/state/country suggestions for a pincode (404 unknown, 503 lookup unavailable). */
  static pincode = async (req: Request, res: Response): Promise<void> => {
    const info = await PincodeService.lookup(String(req.params.pincode));
    if (info === 'not_found') throw new ApiError(404, 'This pincode was not found.', undefined, 'PINCODE_INVALID');
    if (info === 'unavailable') throw ApiError.serviceUnavailable('Pincode lookup is not available right now. Enter the city and state yourself.', 'PINCODE_LOOKUP_UNAVAILABLE');
    ApiResponse.success(res, 'Pincode', info);
  };

  static refresh = async (req: Request, res: Response): Promise<void> => {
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

  static logout = async (req: Request, res: Response): Promise<void> => {
    await AuthService.logout(readRefreshCookie(req, 'tenant'), 'tenant');
    clearRefreshCookie(res, 'tenant');
    ApiResponse.success(res, 'Logged out');
  };

  static logoutEverywhere = async (req: Request, res: Response): Promise<void> => {
    await AuthService.logoutEverywhere(req.user!._id);
    clearRefreshCookie(res, 'tenant');
    ApiResponse.success(res, 'Logged out from all devices');
  };

  static sessions = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Your devices', await SessionService.listActive(req.user!._id, req.auth!.sid));
  };

  static revokeSession = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.sessionId);
    if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid session id.');
    if (!(await SessionService.revoke(id, req.user!._id, 'REVOKED_BY_USER'))) throw ApiError.notFound('Session not found.');
    ApiResponse.success(res, 'Device signed out');
  };

  /** GET /auth/me: everything the frontend needs to render the shell. */
  static me = async (req: Request, res: Response): Promise<void> => {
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

  static updateMe = async (req: Request, res: Response): Promise<void> => {
    const user = await AuthService.updateProfile(req.user!._id, req.body);
    ApiResponse.success(res, 'Profile updated', { user });
  };

  static changePassword = async (req: Request, res: Response): Promise<void> => {
    const user = await AuthService.changePassword(req.user!._id, req.body, req.auth!.sid);
    const tokens = AuthService.accessToken(user, 'tenant', req.auth!.sid, { id: req.auth!.tid!, role: req.auth!.role! });
    ApiResponse.success(res, 'Password changed. Other devices were logged out.', { tokens });
  };

  static forgotPassword = async (req: Request, res: Response): Promise<void> => {
    await AuthService.requestPasswordReset(req.body.email);
    ApiResponse.success(res, 'If an account exists for this email, a reset link has been sent.');
  };

  static resetPassword = async (req: Request, res: Response): Promise<void> => {
    await AuthService.resetPassword(req.body.token, req.body.newPassword);
    ApiResponse.success(res, 'Password updated. Please sign in.');
  };

  // ---- invitations (public: the token is the credential) ----

  static previewInvitation = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Invitation', await InvitationService.preview(req.body.token));
  };

  static acceptInvitation = async (req: Request, res: Response): Promise<void> => {
    const { result, refreshToken } = await AuthService.acceptInvitation(req.body, meta(req));
    setRefreshCookie(res, 'tenant', refreshToken);
    ApiResponse.success(res, 'Invitation accepted', { next: 'app', ...result });
  };

  static declineInvitation = async (req: Request, res: Response): Promise<void> => {
    await InvitationService.decline(req.body.token);
    ApiResponse.success(res, 'Invitation declined');
  };
}

/** Super admin auth (mounted under /platform/auth). */
export class PlatformAuthController {
  static login = async (req: Request, res: Response): Promise<void> => {
    const { user, tokens, refreshToken } = await AuthService.platformLogin(req.body, meta(req));
    setRefreshCookie(res, 'platform', refreshToken);
    ApiResponse.success(res, 'Login successful', { user, tokens });
  };

  static refresh = async (req: Request, res: Response): Promise<void> => {
    try {
      const { result, newRefreshToken } = await AuthService.refresh(readRefreshCookie(req, 'platform'), 'platform');
      applyRefresh(res, 'platform', newRefreshToken);
      ApiResponse.success(res, 'Token refreshed', result);
    } catch (error) {
      if (error instanceof ApiError && error.statusCode === 401) clearRefreshCookie(res, 'platform');
      throw error;
    }
  };

  static logout = async (req: Request, res: Response): Promise<void> => {
    await AuthService.logout(readRefreshCookie(req, 'platform'), 'platform');
    clearRefreshCookie(res, 'platform');
    ApiResponse.success(res, 'Logged out');
  };

  static me = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Super admin profile', { user: req.user, mustChangePassword: req.user!.mustChangePassword });
  };

  static changePassword = async (req: Request, res: Response): Promise<void> => {
    const user = await AuthService.changePassword(req.user!._id, req.body, req.auth!.sid);
    ApiResponse.success(res, 'Password changed', { tokens: AuthService.accessToken(user, 'platform', req.auth!.sid) });
  };
}
