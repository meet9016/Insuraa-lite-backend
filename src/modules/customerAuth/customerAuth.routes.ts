/**
 * Customer app authentication (/api/v1/customer/auth) and account (/api/v1/customer/me) routes.
 *
 * Public (rate-limited per IP; the invitation token/code + email OTP, or the password, are the
 * credential): invitations/preview, invitations/otp, invitations/accept, login, refresh (refresh token
 * in the body), password/forgot, password/verify, password/reset.
 * Customer token (account-level or link-bound): invitations/link, switch, logout, logout-all,
 * sessions, change-password, GET/PATCH /me. Staff, platform and portal tokens are refused.
 */
import { Router } from 'express';
import { asyncHandler } from '../../core/http/asyncHandler.js';
import { validate } from '../../core/middlewares/validate.middleware.js';
import { customerAuthLimiter } from '../../core/middlewares/rateLimiter.js';
import { authenticateCustomer } from '../../core/middlewares/customerAuth.middleware.js';
import * as CustomerAuthController from './customerAuth.controller.js';
import {
  invitationRefSchema,
  acceptInvitationSchema,
  linkInvitationSchema,
  loginSchema,
  refreshSchema,
  switchSchema,
  sessionParams,
  changePasswordSchema,
  forgotPasswordSchema,
  verifyResetOtpSchema,
  resetPasswordSchema,
  updateMeSchema,
} from './customerAuth.validation.js';

const signedIn = authenticateCustomer();

const router = Router();
router.post('/invitations/preview', customerAuthLimiter, validate({ body: invitationRefSchema }), asyncHandler(CustomerAuthController.previewInvitation));
router.post('/invitations/otp', customerAuthLimiter, validate({ body: invitationRefSchema }), asyncHandler(CustomerAuthController.sendInvitationOtp));
router.post('/invitations/accept', customerAuthLimiter, validate({ body: acceptInvitationSchema }), asyncHandler(CustomerAuthController.acceptInvitation));
router.post('/invitations/link', customerAuthLimiter, signedIn, validate({ body: linkInvitationSchema }), asyncHandler(CustomerAuthController.linkInvitation));
router.post('/login', customerAuthLimiter, validate({ body: loginSchema }), asyncHandler(CustomerAuthController.login));
router.post('/refresh', validate({ body: refreshSchema }), asyncHandler(CustomerAuthController.refresh));
router.post('/switch', signedIn, validate({ body: switchSchema }), asyncHandler(CustomerAuthController.switchLink));
router.post('/logout', signedIn, asyncHandler(CustomerAuthController.logout));
router.post('/logout-all', signedIn, asyncHandler(CustomerAuthController.logoutAll));
router.get('/sessions', signedIn, asyncHandler(CustomerAuthController.sessions));
router.delete('/sessions/:sessionId', signedIn, validate({ params: sessionParams }), asyncHandler(CustomerAuthController.revokeSession));
router.post('/change-password', signedIn, validate({ body: changePasswordSchema }), asyncHandler(CustomerAuthController.changePassword));
router.post('/password/forgot', customerAuthLimiter, validate({ body: forgotPasswordSchema }), asyncHandler(CustomerAuthController.forgotPassword));
router.post('/password/verify', customerAuthLimiter, validate({ body: verifyResetOtpSchema }), asyncHandler(CustomerAuthController.verifyResetOtp));
router.post('/password/reset', customerAuthLimiter, validate({ body: resetPasswordSchema }), asyncHandler(CustomerAuthController.resetPassword));

export const customerAuthRoutes = router;

const meRouter = Router();
meRouter.get('/', signedIn, asyncHandler(CustomerAuthController.me));
meRouter.patch('/', signedIn, validate({ body: updateMeSchema }), asyncHandler(CustomerAuthController.updateMe));

export const customerMeRoutes = meRouter;
