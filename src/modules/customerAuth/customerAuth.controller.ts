/**
 * HTTP handlers for the customer app's authentication and account endpoints
 * (/api/v1/customer/auth/*, /api/v1/customer/me). Rules live in customerAuth.service.ts and the
 * platform customerAccounts services. Refresh tokens travel in the JSON body (mobile app; no cookies).
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../core/http/apiResponse.js';
import * as CustomerAuthService from './customerAuth.service.js';
import * as CustomerAccountService from '../platform/customerAccounts/customerAccount.service.js';

const client = (req: Request) => ({ userAgent: req.get('user-agent') ?? undefined, ip: req.ip });
const ref = (req: Request) => ({ token: req.body.token, code: req.body.code });

export const previewInvitation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Invitation', await CustomerAuthService.previewInvitation(ref(req)));
};

export const sendInvitationOtp = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Code sent', await CustomerAuthService.sendInvitationOtp(ref(req)));
};

export const acceptInvitation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Welcome to Insuraa', await CustomerAuthService.acceptInvitation(req.body, client(req)), undefined, 201);
};

export const linkInvitation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Agency added', await CustomerAuthService.linkInvitation(req.customerAccount!, ref(req), req.body.otp));
};

export const login = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Signed in', await CustomerAuthService.login(req.body, client(req)));
};

export const refresh = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Session refreshed', await CustomerAuthService.refresh(req.body.refreshToken, req.body.linkId));
};

export const switchLink = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Agency selected', await CustomerAuthService.switchLink(req.customerAccount!, req.customerAuth!.sessionId, req.body.linkId));
};

export const logout = async (req: Request, res: Response): Promise<void> => {
  await CustomerAccountService.logout(req.customerAccount!._id, req.customerAuth!.sessionId);
  ApiResponse.success(res, 'Signed out');
};

export const logoutAll = async (req: Request, res: Response): Promise<void> => {
  await CustomerAccountService.logoutEverywhere(req.customerAccount!._id);
  ApiResponse.success(res, 'Signed out from all devices');
};

export const sessions = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Your devices', await CustomerAccountService.sessions(req.customerAccount!._id, req.customerAuth!.sessionId));
};

export const revokeSession = async (req: Request, res: Response): Promise<void> => {
  await CustomerAccountService.revokeSession(req.customerAccount!._id, String(req.params.sessionId));
  ApiResponse.success(res, 'Device signed out');
};

export const changePassword = async (req: Request, res: Response): Promise<void> => {
  const tokens = await CustomerAuthService.changePassword(req.customerAccount!, req.customerAuth!, req.body.currentPassword, req.body.newPassword);
  ApiResponse.success(res, 'Password changed. Other devices were signed out.', { tokens });
};

export const forgotPassword = async (req: Request, res: Response): Promise<void> => {
  await CustomerAccountService.requestPasswordReset(req.body.identifier, { ip: req.ip });
  ApiResponse.success(res, 'If an account exists, a code has been sent to its email address.', { resendAfterSec: 60 });
};

export const verifyResetOtp = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Code verified', await CustomerAccountService.verifyPasswordResetOtp(req.body.identifier, req.body.otp));
};

export const resetPassword = async (req: Request, res: Response): Promise<void> => {
  await CustomerAccountService.resetPassword(req.body.resetToken, req.body.newPassword);
  ApiResponse.success(res, 'Password updated. Please sign in.');
};

export const me = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Your account', await CustomerAuthService.me(req.customerAccount!));
};

export const updateMe = async (req: Request, res: Response): Promise<void> => {
  const account = await CustomerAccountService.updateProfile(req.customerAccount!, req.body);
  ApiResponse.success(res, 'Account updated', { account: CustomerAccountService.toPublic(account) });
};
