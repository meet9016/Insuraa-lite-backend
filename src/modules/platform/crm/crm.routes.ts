/**
 * CRM routes, mounted at /api/v1/platform/crm behind requirePlatformTeam (routes/index.ts): a
 * super admin or an active Insuraa staff member. Which clients each may touch is decided in
 * CrmService (staff: assigned clients only). Nothing here changes a client's subscription,
 * payments, lifecycle or data; staff management and assignment are super admin routes
 * (staff/staff.routes.ts).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as CrmController from './crm.controller.js';
import {
  cancelFollowUpSchema,
  clientIdParams,
  clientListFilters,
  completeFollowUpSchema,
  createNoteSchema,
  followUpCountsQuery,
  followUpIdParams,
  followUpsQuery,
  notesQuery,
  rescheduleFollowUpSchema,
} from './crm.validation.js';

const router = Router();

router.get('/dashboard', asyncHandler(CrmController.dashboard));
router.get('/clients', validate({ query: clientListFilters }), asyncHandler(CrmController.listClients));
router.get('/clients/:id', validate({ params: clientIdParams }), asyncHandler(CrmController.getClient));
router.get('/clients/:id/notes', validate({ params: clientIdParams, query: notesQuery }), asyncHandler(CrmController.listNotes));
router.post('/clients/:id/notes', validate({ params: clientIdParams, body: createNoteSchema }), asyncHandler(CrmController.createNote));
router.get('/follow-ups', validate({ query: followUpsQuery }), asyncHandler(CrmController.listFollowUps));
router.get('/follow-ups/counts', validate({ query: followUpCountsQuery }), asyncHandler(CrmController.followUpCounts));
router.post('/follow-ups/:id/complete', validate({ params: followUpIdParams, body: completeFollowUpSchema }), asyncHandler(CrmController.completeFollowUp));
router.post('/follow-ups/:id/cancel', validate({ params: followUpIdParams, body: cancelFollowUpSchema }), asyncHandler(CrmController.cancelFollowUp));
router.patch('/follow-ups/:id', validate({ params: followUpIdParams, body: rescheduleFollowUpSchema }), asyncHandler(CrmController.rescheduleFollowUp));

export const crmRoutes = router;
