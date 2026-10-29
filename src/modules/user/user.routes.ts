import { Router } from 'express';
import { UserController } from './user.controller.js';
import { authenticate, authorize } from '../../middlewares/auth.middleware.js';
import { UserRole } from '../../constants/roles.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

// User management endpoints protected with ADMIN role
router.use(authenticate);
router.use(authorize(UserRole.ADMIN));

router.get('/', asyncHandler(UserController.getAllUsers));
router.get('/:id', asyncHandler(UserController.getUserById));
router.patch('/:id', asyncHandler(UserController.updateUser));
router.delete('/:id', asyncHandler(UserController.deleteUser));

export const userRoutes = router;

