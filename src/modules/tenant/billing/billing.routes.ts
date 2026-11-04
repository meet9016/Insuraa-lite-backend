/**
 * Routes for the client's billing page, mounted at /api/v1/app/billing with
 * tenantContext() in routes/index.ts (only companies with access; a blocked company sees its
 * "trial ended" message instead). Online payment is a later phase.
 *
 * Next step (not built): POST /checkout creates a Razorpay order, and a /webhooks/razorpay
 * route calls BillingService.activatePlan after verifying the signature.
 */
import { RequestHandler, Router } from 'express';
import { ApiError } from '../../../core/http/apiError.js';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as TenantBillingController from './billing.controller.js';

const router = Router();

// Agents sell for the company but are not part of running it: no plan or billing details.
const notForAgents: RequestHandler = (req, _res, next) => (req.membership?.role === 'agent' ? next(ApiError.forbidden('Billing is not available to agents.', 'ROLE_REQUIRED')) : next());

router.get('/', notForAgents, asyncHandler(TenantBillingController.overview));
router.get('/history', requirePermission('billing.read'), asyncHandler(TenantBillingController.history));

export const tenantBillingRoutes = router;
