/**
 * Routes for follow-ups, mounted at /api/v1/app/follow-ups behind tenantContext.
 * followups.read to view, followups.manage to schedule, complete, reschedule or cancel. Agents
 * reach only the follow-ups of policies assigned to them (FollowUpService).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as FollowUpController from './followUp.controller.js';
import { calendarQuerySchema, closeFollowUpSchema, createFollowUpSchema, followUpNotesSchema, listFollowUpsQuerySchema, rescheduleFollowUpSchema } from './followUp.validation.js';

const router = Router();
const canManage = requirePermission('followups.manage');

router.get('/', requirePermission('followups.read'), validate({ query: listFollowUpsQuerySchema }), asyncHandler(FollowUpController.list));
router.get('/calendar', requirePermission('followups.read'), validate({ query: calendarQuerySchema }), asyncHandler(FollowUpController.calendar));
router.post('/', canManage, validate({ body: createFollowUpSchema }), asyncHandler(FollowUpController.create));
router.patch('/:id', canManage, validate({ body: followUpNotesSchema }), asyncHandler(FollowUpController.updateNotes));
router.post('/:id/complete', canManage, validate({ body: closeFollowUpSchema }), asyncHandler(FollowUpController.complete));
router.post('/:id/cancel', canManage, validate({ body: closeFollowUpSchema }), asyncHandler(FollowUpController.cancel));
router.post('/:id/reschedule', canManage, validate({ body: rescheduleFollowUpSchema }), asyncHandler(FollowUpController.reschedule));

export const followUpRoutes = router;
