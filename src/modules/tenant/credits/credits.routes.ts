/**
 * Policy credits, mounted at /api/v1/app/policy-credits behind tenantContext.
 *
 *   GET /me                     the signed-in member's credits (an agent: their own allocation)
 *   GET /                       the company's pool and every agent's allocation      agents.read
 *   PUT /agents/:membershipId   set an agent's allocation { allocated }              agents.manage
 * Agents never reach the last two: agents.read / agents.manage can't be granted to agents
 * (permissions.ts), and the role is checked again here.
 */
import { RequestHandler, Router } from 'express';
import { ApiError } from '../../../core/http/apiError.js';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as CreditsController from './credits.controller.js';
import { allocationParams, allocationSchema } from './credits.validation.js';

const router = Router();
const notForAgents: RequestHandler = (req, _res, next) =>
  req.membership?.role === 'agent' ? next(ApiError.forbidden('Agents cannot view or change credit allocations.', 'AGENT_CANNOT_ALLOCATE')) : next();

router.get('/me', asyncHandler(CreditsController.mine));
router.get('/', notForAgents, requirePermission('agents.read'), asyncHandler(CreditsController.overview));
router.put('/agents/:membershipId', notForAgents, requirePermission('agents.manage'), validate({ params: allocationParams, body: allocationSchema }), asyncHandler(CreditsController.allocate));

export const creditRoutes = router;
