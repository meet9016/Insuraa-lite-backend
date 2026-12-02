/**
 * Premium calendar, mounted at /api/v1/app/renewals behind tenantContext.
 *
 *   GET  /overview            figures, 12 months and filter choices of a year   policies.read
 *   GET  /                    the events of a year / month / day, paged          policies.read
 *   GET  /month               one month as calendar days                         policies.read
 *   GET  /export              the list as CSV                                    policies.read + policies.export
 *   GET  /policies/:id        one policy's renewal, cycles and history           policies.read
 *   POST /policies/:id/stage  set the stage of a renewal                         followups.manage
 *   POST /bulk/stage           set the stage of up to 100 renewals                 followups.manage
 *   POST /bulk/agent           assign the agent of up to 100 policies              policies.assign
 *   POST /reminders            email reminders, or record WhatsApp ones            followups.manage + customers.update
 * Agents reach only the policies they can see (RenewalService, policyAccess.ts).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import { objectIdParam } from '../../../core/validation/common.js';
import * as RenewalController from './renewal.controller.js';
import { bulkAgentSchema, bulkStageSchema, reminderSchema, renewalFiltersSchema, renewalListSchema, renewalMonthSchema, setStageSchema } from './renewal.validation.js';

const router = Router();
router.use(requirePermission('policies.read'));

router.get('/overview', validate({ query: renewalFiltersSchema }), asyncHandler(RenewalController.overview));
router.get('/month', validate({ query: renewalMonthSchema }), asyncHandler(RenewalController.month));
router.get('/export', requirePermission('policies.export'), validate({ query: renewalListSchema }), asyncHandler(RenewalController.exportCsv));
router.get('/', validate({ query: renewalListSchema }), asyncHandler(RenewalController.list));
router.get('/policies/:id', validate({ params: objectIdParam }), asyncHandler(RenewalController.ofPolicy));
router.post('/policies/:id/stage', requirePermission('followups.manage'), validate({ params: objectIdParam, body: setStageSchema }), asyncHandler(RenewalController.setStage));
router.post('/bulk/stage', requirePermission('followups.manage'), validate({ body: bulkStageSchema }), asyncHandler(RenewalController.bulkStage));
router.post('/bulk/agent', requirePermission('policies.assign'), validate({ body: bulkAgentSchema }), asyncHandler(RenewalController.bulkAgent));
router.post('/reminders', requirePermission('followups.manage'), requirePermission('customers.update'), validate({ body: reminderSchema }), asyncHandler(RenewalController.remind));

export const renewalRoutes = router;
