import { Router } from 'express';
import { AuthController } from '../controllers/auth/auth.controller.js';
import { validate } from '../middlewares/validate.middleware.js';
import { authenticate } from '../middlewares/auth.middleware.js';
import { authRateLimiter } from '../middlewares/rateLimiter.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  registerSchema,
  loginSchema,
  refreshTokenSchema,
  updateProfileSchema,
  changePasswordSchema,
} from '../validations/auth.validation.js';

const router = Router();

router.post(
  '/register',
  authRateLimiter,
  validate({ body: registerSchema }),
  asyncHandler(AuthController.register)
);

router.post(
  '/login',
  authRateLimiter,
  validate({ body: loginSchema }),
  asyncHandler(AuthController.login)
);

router.post(
  '/refresh',
  validate({ body: refreshTokenSchema }),
  asyncHandler(AuthController.refreshToken)
);

router.post('/logout', authenticate, asyncHandler(AuthController.logout));

router.get('/me', authenticate, asyncHandler(AuthController.getMe));

router.patch(
  '/me',
  authenticate,
  validate({ body: updateProfileSchema }),
  asyncHandler(AuthController.updateMe)
);

router.post(
  '/change-password',
  authenticate,
  validate({ body: changePasswordSchema }),
  asyncHandler(AuthController.changePassword)
);

export const authRoutes = router;

