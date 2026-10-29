import { Router } from 'express';
import { SuperAdminUserController } from '../../controllers/super-admin/user/user.controller.js';
import { authenticate, authorize } from '../../middlewares/auth.middleware.js';
import { validate } from '../../middlewares/validate.middleware.js';
import {
  createUserSchema,
  updateUserSchema,
  updateStatusSchema,
  resetPasswordSchema,
} from '../../validations/super-admin.validation.js';
import { UserRole } from '../../constants/roles.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

router.use(authenticate);
router.use(authorize(UserRole.SUPER_ADMIN));

router.get('/', asyncHandler(SuperAdminUserController.getAllUsers));
router.post(
  '/',
  validate({ body: createUserSchema }),
  asyncHandler(SuperAdminUserController.createUser)
);

router.get('/:id', asyncHandler(SuperAdminUserController.getUserById));
router.patch(
  '/:id',
  validate({ body: updateUserSchema }),
  asyncHandler(SuperAdminUserController.updateUser)
);

router.patch(
  '/:id/status',
  validate({ body: updateStatusSchema }),
  asyncHandler(SuperAdminUserController.toggleStatus)
);

router.patch(
  '/:id/reset-password',
  validate({ body: resetPasswordSchema }),
  asyncHandler(SuperAdminUserController.resetPassword)
);

router.delete('/:id', asyncHandler(SuperAdminUserController.deleteUser));

export const superAdminUserRoutes = router;

