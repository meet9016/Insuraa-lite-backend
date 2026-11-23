/**
 * Routes for policies, mounted at /api/v1/app/policies behind tenantContext.
 * policies.read / create / update / delete permissions of the current membership.
 * GET /summary: the dashboard overview (counts, premium, monthly trend, renewals due, latest).
 * GET /export: the filtered list as a CSV file for Excel. POST /:id/agent (policies.assign): assign
 * or remove the policy's agent. Agents only ever reach their own policies (policyAccess.ts).
 */
import { RequestHandler, Router } from 'express';
import { ApiError } from '../../../core/http/apiError.js';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as PolicyController from './policy.controller.js';
import { createPolicySchema, updatePolicySchema, policyStatusSchema, listPoliciesQuerySchema, exportPoliciesQuerySchema, assignAgentSchema } from './policy.validation.js';

const router = Router();
// Agents add policies only from their own PDF upload (each used one of their credits); checked
// before the body is validated, and again in PolicyService.create.
const agentsFromUploadOnly: RequestHandler = (req, _res, next) =>
  req.membership?.role === 'agent' && !(req.body as { extractionJobId?: unknown } | undefined)?.extractionJobId
    ? next(ApiError.forbidden('Agents add policies by uploading the policy PDF.', 'AGENT_UPLOAD_ONLY'))
    : next();

router.get('/', requirePermission('policies.read'), validate({ query: listPoliciesQuerySchema }), asyncHandler(PolicyController.list));
router.get('/summary', requirePermission('policies.read'), asyncHandler(PolicyController.summary));
router.get('/export', requirePermission('policies.read'), requirePermission('policies.export'), validate({ query: exportPoliciesQuerySchema }), asyncHandler(PolicyController.exportCsv));
router.get('/:id', requirePermission('policies.read'), asyncHandler(PolicyController.get));
// An attached policy PDF (only a document listed on this company's policy).
router.get('/:id/documents/:documentId', requirePermission('policies.read'), asyncHandler(PolicyController.document));
router.post('/', requirePermission('policies.create'), agentsFromUploadOnly, validate({ body: createPolicySchema }), asyncHandler(PolicyController.create));
router.patch('/:id', requirePermission('policies.update'), validate({ body: updatePolicySchema }), asyncHandler(PolicyController.update));
router.post('/:id/agent', requirePermission('policies.assign'), validate({ body: assignAgentSchema }), asyncHandler(PolicyController.assignAgent));
router.post('/:id/status', requirePermission('policies.update'), validate({ body: policyStatusSchema }), asyncHandler(PolicyController.changeStatus));
router.delete('/:id', requirePermission('policies.delete'), asyncHandler(PolicyController.remove));

export const policyRoutes = router;
