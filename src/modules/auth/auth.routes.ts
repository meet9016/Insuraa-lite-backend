/**
 * Routes for client authentication (/api/v1/auth) and super admin authentication
 * (/api/v1/platform/auth). Maps URLs to rate limiting, CSRF protection (cookie endpoints),
 * validation, auth guards and controllers. Routes reachable while a password change is pending
 * are marked with allowPasswordChange.
 */
import { Router } from 'express';
import { asyncHandler } from '../../core/http/asyncHandler.js';
import { validate } from '../../core/middlewares/validate.middleware.js';
import { authRateLimiter, registrationLookupLimiter, registrationStartLimiter } from '../../core/middlewares/rateLimiter.js';
import { csrfGuard } from '../../core/middlewares/csrf.middleware.js';
import { authenticate, requirePlatformAllowPasswordChange } from '../../core/middlewares/authenticate.middleware.js';
import { tenantContext } from '../../core/middlewares/tenantContext.middleware.js';
import * as AuthController from './auth.controller.js';
import * as PlatformAuthController from './platformAuth.controller.js';
import {
  loginSchema,
  registerStartSchema,
  registrationTokenSchema,
  verifyEmailSchema,
  verifyPhoneSchema,
  resendSchema,
  pincodeParams,
  selectTenantSchema,
  switchTenantSchema,
  refreshSchema,
  updateProfileSchema,
  changePasswordSchema,
  invitationTokenSchema,
  acceptInvitationSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} from './auth.validation.js';

const passwordChangeAllowed = authenticate('tenant', { allowPasswordChange: true });

/** Client app auth: /api/v1/auth */
const router = Router();

// Company registration (7-day trial): details -> verify email + SMS code -> complete. The old
// one-step /signup was removed: no company exists until both email and phone are verified.
// Limits: per IP (these middlewares) and per mobile number / email address whatever the IP
// (RegistrationService, registrationThrottle.model.ts).
router.post('/register/start', registrationStartLimiter, authRateLimiter, validate({ body: registerStartSchema }), asyncHandler(AuthController.registerStart));
router.post('/register/status', registrationLookupLimiter, validate({ body: registrationTokenSchema }), asyncHandler(AuthController.registerStatus));
router.post('/register/verify-email', authRateLimiter, validate({ body: verifyEmailSchema }), asyncHandler(AuthController.registerVerifyEmail));
router.post('/register/verify-phone', authRateLimiter, validate({ body: verifyPhoneSchema }), asyncHandler(AuthController.registerVerifyPhone));
router.post('/register/resend', authRateLimiter, validate({ body: resendSchema }), asyncHandler(AuthController.registerResend));
router.post('/register/complete', authRateLimiter, validate({ body: registrationTokenSchema }), asyncHandler(AuthController.registerComplete));
router.get('/register/pincode/:pincode', registrationLookupLimiter, validate({ params: pincodeParams }), asyncHandler(AuthController.pincode));
router.post('/login', authRateLimiter, validate({ body: loginSchema }), asyncHandler(AuthController.login));
router.post('/select-tenant', authRateLimiter, validate({ body: selectTenantSchema }), asyncHandler(AuthController.selectTenant));
router.post('/refresh', csrfGuard, validate({ body: refreshSchema }), asyncHandler(AuthController.refresh));
router.post('/logout', csrfGuard, asyncHandler(AuthController.logout));

// Password reset and invitations: public, the emailed one-time token is the credential.
router.post('/password/forgot', authRateLimiter, validate({ body: forgotPasswordSchema }), asyncHandler(AuthController.forgotPassword));
router.post('/password/reset', authRateLimiter, validate({ body: resetPasswordSchema }), asyncHandler(AuthController.resetPassword));
router.post('/invitations/preview', authRateLimiter, validate({ body: invitationTokenSchema }), asyncHandler(AuthController.previewInvitation));
router.post('/invitations/accept', authRateLimiter, validate({ body: acceptInvitationSchema }), asyncHandler(AuthController.acceptInvitation));
router.post('/invitations/decline', authRateLimiter, validate({ body: invitationTokenSchema }), asyncHandler(AuthController.declineInvitation));

// Switching tenant only needs a valid user; the target membership is checked in the service.
router.post('/switch-tenant', authenticate('tenant'), validate({ body: switchTenantSchema }), asyncHandler(AuthController.switchTenant));
router.post('/logout-all', passwordChangeAllowed, asyncHandler(AuthController.logoutEverywhere));
router.get('/sessions', passwordChangeAllowed, asyncHandler(AuthController.sessions));
router.delete('/sessions/:sessionId', passwordChangeAllowed, asyncHandler(AuthController.revokeSession));

// /me also works while the workspace is still being prepared (never for a blocked company).
router.get('/me', tenantContext({ allowNotReady: true, allowPasswordChange: true }), asyncHandler(AuthController.me));
router.patch('/me', authenticate('tenant'), validate({ body: updateProfileSchema }), asyncHandler(AuthController.updateMe));
router.post('/change-password', passwordChangeAllowed, validate({ body: changePasswordSchema }), asyncHandler(AuthController.changePassword));

export const authRoutes = router;

/** Super admin auth: /api/v1/platform/auth */
const platformRouter = Router();

platformRouter.post('/login', authRateLimiter, validate({ body: loginSchema }), asyncHandler(PlatformAuthController.login));
platformRouter.post('/refresh', csrfGuard, asyncHandler(PlatformAuthController.refresh));
platformRouter.post('/logout', csrfGuard, asyncHandler(PlatformAuthController.logout));
platformRouter.post('/password/forgot', authRateLimiter, validate({ body: forgotPasswordSchema }), asyncHandler(AuthController.forgotPassword));
platformRouter.post('/password/reset', authRateLimiter, validate({ body: resetPasswordSchema }), asyncHandler(AuthController.resetPassword));
platformRouter.get('/me', ...requirePlatformAllowPasswordChange, asyncHandler(PlatformAuthController.me));
platformRouter.post('/change-password', ...requirePlatformAllowPasswordChange, validate({ body: changePasswordSchema }), asyncHandler(PlatformAuthController.changePassword));

export const platformAuthRoutes = platformRouter;
