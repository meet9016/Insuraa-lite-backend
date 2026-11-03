/**
 * Routes for the staff directory, mounted at /api/v1/app/staff behind tenantContext.
 * staff.read to view, staff.update to edit a member's organization profile.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as StaffController from './staff.controller.js';
import { updateStaffProfileSchema } from './staff.validation.js';

const router = Router();

router.get('/', requirePermission('staff.read'), asyncHandler(StaffController.list));
router.get('/:userId', requirePermission('staff.read'), asyncHandler(StaffController.get));
router.put('/:userId/profile', requirePermission('staff.update'), validate({ body: updateStaffProfileSchema }), asyncHandler(StaffController.updateProfile));

export const staffRoutes = router;
