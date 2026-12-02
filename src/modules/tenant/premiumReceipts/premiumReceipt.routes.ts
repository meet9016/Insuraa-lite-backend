/**
 * Premium receipts, mounted at /api/v1/app/premium-receipts behind tenantContext.
 *
 *   GET  /policies/:id                    schedule, receipts and outstanding of a policy   policies.read
 *   POST /policies/:id                    record a receipt                                 policies.update
 *   POST /policies/:id/:receiptId/void    void a receipt, with a reason                    policies.update
 *   GET  /customers/:id                   one customer's premium, policy by policy         customers.read + policies.read
 */
import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import { objectId, objectIdParam } from '../../../core/validation/common.js';
import * as ReceiptService from './premiumReceipt.service.js';
import { recordReceiptSchema, voidReceiptSchema } from './premiumReceipt.validation.js';

const router = Router();
const userId = (req: Request) => new Types.ObjectId(req.auth!.sub);
router.use(requirePermission('policies.read'));

router.get('/policies/:id', validate({ params: objectIdParam }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Premium', await ReceiptService.ofPolicy(String(req.params.id)));
}));
router.post('/policies/:id', requirePermission('policies.update'), validate({ params: objectIdParam, body: recordReceiptSchema }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.created(res, 'Receipt recorded', await ReceiptService.record(String(req.params.id), req.body, userId(req)));
}));
router.post('/policies/:id/:receiptId/void', requirePermission('policies.update'), validate({ params: z.object({ id: objectId, receiptId: objectId }), body: voidReceiptSchema }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Receipt voided', await ReceiptService.voidReceipt(String(req.params.id), String(req.params.receiptId), req.body.reason, { userId: userId(req), role: req.membership!.role }));
}));
router.get('/customers/:id', requirePermission('customers.read'), validate({ params: objectIdParam }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Premium', await ReceiptService.ofCustomer(String(req.params.id)));
}));

export const premiumReceiptRoutes = router;
