/**
 * Staff Management routes, mounted at /api/v1/platform/staff (super admin only: requirePlatform
 * where the /platform router is mounted). Staff themselves never reach these.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as StaffController from './staff.controller.js';
import { assignClientsSchema, createStaffSchema, listStaffQuery, staffIdParams, staffPasswordSchema, staffStatusSchema, updateStaffSchema } from './staff.validation.js';

const router = Router();

router.get('/', validate({ query: listStaffQuery }), asyncHandler(StaffController.list));
router.post('/', validate({ body: createStaffSchema }), asyncHandler(StaffController.create));
router.get('/options', asyncHandler(StaffController.options));
// Assign / reassign / unassign clients (one or many at once).
router.post('/assignments', validate({ body: assignClientsSchema }), asyncHandler(StaffController.assign));
router.get('/:id', validate({ params: staffIdParams }), asyncHandler(StaffController.detail));
router.patch('/:id', validate({ params: staffIdParams, body: updateStaffSchema }), asyncHandler(StaffController.update));
router.patch('/:id/status', validate({ params: staffIdParams, body: staffStatusSchema }), asyncHandler(StaffController.setStatus));
router.post('/:id/password', validate({ params: staffIdParams, body: staffPasswordSchema }), asyncHandler(StaffController.setPassword));

export const staffRoutes = router;
