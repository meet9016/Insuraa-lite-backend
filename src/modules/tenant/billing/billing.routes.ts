/**
 * Routes for the client's billing page, mounted at /api/v1/app/billing with
 * tenantContext() in routes/index.ts (only companies with access; a blocked company sees its
 * "trial ended" message instead). Online payment is a later phase.
 *
 * Next step (not built): POST /checkout creates a Razorpay order, and a /webhooks/razorpay
 * route calls BillingService.activatePlan after verifying the signature.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as TenantBillingController from './billing.controller.js';

const router = Router();

router.get('/', asyncHandler(TenantBillingController.overview));
router.get('/history', requirePermission('billing.read'), asyncHandler(TenantBillingController.history));

export const tenantBillingRoutes = router;
