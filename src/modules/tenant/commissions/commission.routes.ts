/**
 * Routes for commissions, mounted at /api/v1/app/commissions behind tenantContext.
 * commissions.read to view (agents: only their own share and the payouts made to them),
 * commissions.manage to add or edit a Pending record, commissions.approve for everything that
 * touches money: approve, send back, cancel, hold, adjust, record / allocate / reverse payments.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as CommissionController from './commission.controller.js';
import { receivePdf } from '../extractions/upload.middleware.js';
import { adjustCommissionSchema, allocateSchema, commissionFiltersSchema, commissionStatusSchema, createCommissionSchema, createPaymentSchema, eligibleQuerySchema, exportCommissionsQuerySchema, holdSchema, listCommissionsQuerySchema, listPaymentsQuerySchema, reverseSchema, updateCommissionSchema } from './commission.validation.js';

const router = Router();
const canRead = requirePermission('commissions.read');
const canSettle = requirePermission('commissions.approve');

router.get('/', canRead, validate({ query: listCommissionsQuerySchema }), asyncHandler(CommissionController.list));
router.get('/summary', canRead, validate({ query: commissionFiltersSchema }), asyncHandler(CommissionController.summary));
router.get('/by-agent', canRead, validate({ query: commissionFiltersSchema }), asyncHandler(CommissionController.byAgent));
router.get('/export', canRead, requirePermission('commissions.export'), validate({ query: exportCommissionsQuerySchema }), asyncHandler(CommissionController.exportCsv));
router.get('/payments', canRead, validate({ query: listPaymentsQuerySchema }), asyncHandler(CommissionController.listPayments));
router.get('/payments/eligible', canSettle, validate({ query: eligibleQuerySchema }), asyncHandler(CommissionController.eligible));
router.post('/payments', canSettle, validate({ body: createPaymentSchema }), asyncHandler(CommissionController.createPayment));
router.get('/payments/:id', canRead, asyncHandler(CommissionController.getPayment));
router.get('/payments/:id/attachment', canRead, asyncHandler(CommissionController.paymentAttachment));
router.post('/payments/:id/attachment', canSettle, receivePdf, asyncHandler(CommissionController.attachPayment));
router.post('/payments/:id/allocate', canSettle, validate({ body: allocateSchema }), asyncHandler(CommissionController.allocate));
router.post('/payments/:id/allocations/:allocationId/reverse', canSettle, validate({ body: reverseSchema }), asyncHandler(CommissionController.reverseAllocation));
router.post('/payments/:id/reverse', canSettle, validate({ body: reverseSchema }), asyncHandler(CommissionController.reversePayment));
router.get('/policy/:policyId', canRead, asyncHandler(CommissionController.forPolicy));
router.get('/:id', canRead, asyncHandler(CommissionController.get));
router.post('/', requirePermission('commissions.manage'), validate({ body: createCommissionSchema }), asyncHandler(CommissionController.create));
router.patch('/:id', requirePermission('commissions.manage'), validate({ body: updateCommissionSchema }), asyncHandler(CommissionController.update));
router.post('/:id/status', canSettle, validate({ body: commissionStatusSchema }), asyncHandler(CommissionController.changeStatus));
router.post('/:id/adjust', canSettle, validate({ body: adjustCommissionSchema }), asyncHandler(CommissionController.adjust));
router.post('/:id/hold', canSettle, validate({ body: holdSchema }), asyncHandler(CommissionController.hold));

export const commissionRoutes = router;
