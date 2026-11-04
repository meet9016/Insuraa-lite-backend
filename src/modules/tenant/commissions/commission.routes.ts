/**
 * Routes for commissions, mounted at /api/v1/app/commissions behind tenantContext.
 * commissions.read to view (agents: only their own records), commissions.manage to add or edit a
 * Pending record, commissions.approve to approve, pay, send back or cancel.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as CommissionController from './commission.controller.js';
import { commissionStatusSchema, createCommissionSchema, exportCommissionsQuerySchema, listCommissionsQuerySchema, updateCommissionSchema } from './commission.validation.js';

const router = Router();
const canRead = requirePermission('commissions.read');

router.get('/', canRead, validate({ query: listCommissionsQuerySchema }), asyncHandler(CommissionController.list));
router.get('/by-agent', canRead, validate({ query: exportCommissionsQuerySchema }), asyncHandler(CommissionController.byAgent));
router.get('/export', canRead, validate({ query: exportCommissionsQuerySchema }), asyncHandler(CommissionController.exportCsv));
router.get('/policy/:policyId', canRead, asyncHandler(CommissionController.forPolicy));
router.get('/:id', canRead, asyncHandler(CommissionController.get));
router.post('/', requirePermission('commissions.manage'), validate({ body: createCommissionSchema }), asyncHandler(CommissionController.create));
router.patch('/:id', requirePermission('commissions.manage'), validate({ body: updateCommissionSchema }), asyncHandler(CommissionController.update));
router.post('/:id/status', requirePermission('commissions.approve'), validate({ body: commissionStatusSchema }), asyncHandler(CommissionController.changeStatus));

export const commissionRoutes = router;
