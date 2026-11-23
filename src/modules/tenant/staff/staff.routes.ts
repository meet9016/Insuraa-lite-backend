/**
 * Routes for a member's organization profile, mounted at /api/v1/app/staff behind tenantContext.
 * staff.read to view one, staff.update to edit it. The list of people is GET /app/team.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as StaffController from './staff.controller.js';
import { updateStaffProfileSchema } from './staff.validation.js';

const router = Router();

router.get('/:userId', requirePermission('staff.read'), asyncHandler(StaffController.get));
router.put('/:userId/profile', requirePermission('staff.update'), validate({ body: updateStaffProfileSchema }), asyncHandler(StaffController.updateProfile));

export const staffRoutes = router;
