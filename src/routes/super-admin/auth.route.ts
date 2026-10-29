import { Router } from 'express';
import { SuperAdminAuthController } from '../../controllers/super-admin/auth/auth.controller.js';
import { authenticate, authorize } from '../../middlewares/auth.middleware.js';
import { validate } from '../../middlewares/validate.middleware.js';
import { superAdminLoginSchema } from '../../validations/super-admin.validation.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { UserRole } from '../../constants/roles.js';

const router = Router();

router.post(
  '/login',
  validate({ body: superAdminLoginSchema }),
  asyncHandler(SuperAdminAuthController.login)
);

router.get(
  '/me',
  authenticate,
  authorize(UserRole.SUPER_ADMIN),
  asyncHandler(SuperAdminAuthController.getMe)
);

router.post('/logout', asyncHandler(SuperAdminAuthController.logout));

export const superAdminAuthRoutes = router;

