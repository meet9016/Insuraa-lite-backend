/**
 * Routes for platform-wide user management, mounted at /api/v1/platform/users (super admin only).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as UserController from './user.controller.js';
import { listUsersQuery, updateUserStatusSchema, resetPasswordSchema } from './user.validation.js';

const router = Router();

router.get('/', validate({ query: listUsersQuery }), asyncHandler(UserController.list));
router.get('/:id', asyncHandler(UserController.detail));
router.patch('/:id/status', validate({ body: updateUserStatusSchema }), asyncHandler(UserController.setStatus));
router.post('/:id/reset-password', validate({ body: resetPasswordSchema }), asyncHandler(UserController.resetPassword));

export const userRoutes = router;
