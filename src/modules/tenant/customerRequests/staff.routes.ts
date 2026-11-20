/**
 * Staff side of the Insuraa Customer app features (business web app), under /api/v1/app (tenantContext):
 *
 *   /document-requests        GET ?customerId=&status=open|all   POST { customerId, title, ... }   documents.request
 *   /document-requests/:id/cancel | /fulfil                                                        documents.request
 *   /shared-documents         GET ?customerId=          documents shared WITH THIS MEMBER          documents.sharedRead
 *   /shared-documents/:grantId/content?disposition=     the file (grant re-checked each time)    documents.sharedRead
 *   /customer-requests        GET ?status=&type=&customerId=                                       customerRequests.read
 *   /customer-requests/:id/approve | /reject { reason }                                            customerRequests.manage
 *   /claim-assistance         GET ?status=&customerId=   GET /:id                                  customerRequests.read
 *   /claim-assistance/:id/status { status, note, linkedClaimId } | /messages { text, requestInfo }  customerRequests.manage
 * Agents: only customers they can see (customerAccess.ts), enforced in the services.
 */
import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import { objectId } from '../../../core/validation/common.js';
import * as Vault from '../vault/vault.service.js';
import { VAULT_CATEGORIES } from '../vault/vault.models.js';
import * as Requests from './customerRequests.service.js';
import { CLAIM_ASSIST_STATUSES, CUSTOMER_REQUEST_TYPES } from './customerRequests.models.js';
import { sendFile } from '../../customer/customerFeatures.controller.js';

const idParams = z.object({ id: objectId }).strict();
const listQuery = z.object({ customerId: objectId.optional(), status: z.enum(['open', 'closed', 'all']).optional(), type: z.enum(CUSTOMER_REQUEST_TYPES).optional() }).strict();
const createDocumentRequest = z
  .object({
    customerId: objectId,
    title: z.string().trim().min(3).max(80),
    category: z.enum(VAULT_CATEGORIES),
    reason: z.string().trim().min(5).max(500),
    download: z.boolean().default(false),
    accessDays: z.number().int().min(1).max(365).default(30),
    dueInDays: z.number().int().min(1).max(60).default(14),
    relatedPolicyId: objectId.optional(),
  })
  .strict();
const contentQuery = z.object({ disposition: z.enum(['inline', 'attachment']).default('inline') }).strict();
const rejectBody = z.object({ reason: z.string().trim().min(3, 'Give the customer a reason').max(500) }).strict();
const approveBody = z.object({ note: z.string().trim().max(500).optional() }).strict();
const statusBody = z.object({ status: z.enum(CLAIM_ASSIST_STATUSES).exclude(['Submitted', 'Cancelled']), note: z.string().trim().max(500).optional(), linkedClaimId: objectId.optional() }).strict();
const messageBody = z.object({ text: z.string().trim().min(1).max(2000), requestInfo: z.boolean().default(false) }).strict();

const me = (req: Request) => req.user!._id;
const perms = (req: Request) => req.permissions ?? [];
const canManage = (req: Request) => perms(req).includes('customerRequests.manage');

const router = Router();

router.get('/document-requests', requirePermission('documents.request'), validate({ query: listQuery }), asyncHandler(async (req: Request, res: Response) => {
  const q = req.query as z.infer<typeof listQuery>;
  ApiResponse.success(res, 'Document requests', await Vault.staffRequests({ customerId: q.customerId, status: q.status }, me(req)));
}));
router.post('/document-requests', requirePermission('documents.request'), validate({ body: createDocumentRequest }), asyncHandler(async (req: Request, res: Response) => {
  const { customerId, ...input } = req.body as z.infer<typeof createDocumentRequest>;
  ApiResponse.created(res, 'Request sent to the customer', await Vault.createRequest(customerId, input, me(req)));
}));
router.post('/document-requests/:id/cancel', requirePermission('documents.request'), validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Request cancelled', await Vault.cancelRequest(String(req.params.id), me(req), canManage(req)));
}));
router.post('/document-requests/:id/fulfil', requirePermission('documents.request'), validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Request fulfilled', await Vault.fulfilRequest(String(req.params.id), me(req), canManage(req)));
}));

router.get('/shared-documents', requirePermission('documents.sharedRead'), validate({ query: z.object({ customerId: objectId.optional() }).strict() }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Shared documents', await Vault.sharedWithMe(me(req), perms(req), (req.query as { customerId?: string }).customerId));
}));
router.get('/shared-documents/:id/content', requirePermission('documents.sharedRead'), validate({ params: idParams, query: contentQuery }), asyncHandler(async (req: Request, res: Response) => {
  const { disposition } = req.query as z.infer<typeof contentQuery>;
  sendFile(res, await Vault.openShared(String(req.params.id), disposition, me(req), perms(req)), disposition);
}));

router.get('/customer-requests', requirePermission('customerRequests.read'), validate({ query: listQuery }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Customer requests', await Requests.staffRequests(req.query as z.infer<typeof listQuery>));
}));
router.post('/customer-requests/:id/approve', requirePermission('customerRequests.manage'), validate({ params: idParams, body: approveBody }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Request approved and applied', await Requests.decideRequest(String(req.params.id), { approve: true, reason: req.body.note }, me(req), perms(req)));
}));
router.post('/customer-requests/:id/reject', requirePermission('customerRequests.manage'), validate({ params: idParams, body: rejectBody }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Request rejected', await Requests.decideRequest(String(req.params.id), { approve: false, reason: req.body.reason }, me(req), perms(req)));
}));

router.get('/claim-assistance', requirePermission('customerRequests.read'), validate({ query: listQuery }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Claim assistance', await Requests.staffAssistance(req.query as z.infer<typeof listQuery>));
}));
router.get('/claim-assistance/:id', requirePermission('customerRequests.read'), validate({ params: idParams }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Claim assistance', await Requests.staffAssistanceOne(String(req.params.id)));
}));
router.post('/claim-assistance/:id/status', requirePermission('customerRequests.manage'), validate({ params: idParams, body: statusBody }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Status updated', await Requests.updateAssistance(String(req.params.id), req.body, me(req)));
}));
router.post('/claim-assistance/:id/messages', requirePermission('customerRequests.manage'), validate({ params: idParams, body: messageBody }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Message sent', await Requests.messageAssistance(String(req.params.id), req.body, me(req)));
}));

export const customerWorkRoutes = router;
