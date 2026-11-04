/**
 * Routes for the Agent Master, mounted at /api/v1/app/agents behind tenantContext.
 * agents.read to view agents and their business; agents.manage to create sub-agents, edit
 * profiles and hierarchy, activate / deactivate, delete unused records and send login
 * invitations; GET /options (policies.assign) lists the active agents for the Assign Agent dialog.
 * GET /me/dashboard is the signed-in agent's own figures (agents only).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as AgentController from './agent.controller.js';
import { agentInviteSchema, agentProfileSchema, agentStatusSchema, createAgentSchema, listAgentsQuerySchema } from './agent.validation.js';

const router = Router();
const canRead = requirePermission('agents.read');
const canManage = requirePermission('agents.manage');

router.get('/', canRead, validate({ query: listAgentsQuerySchema }), asyncHandler(AgentController.list));
router.post('/', canManage, validate({ body: createAgentSchema }), asyncHandler(AgentController.create));
router.get('/options', requirePermission('policies.assign'), asyncHandler(AgentController.options));
router.get('/me/dashboard', requirePermission('policies.read'), asyncHandler(AgentController.myDashboard));
router.get('/:userId', canRead, asyncHandler(AgentController.get));
router.put('/:userId/profile', canManage, validate({ body: agentProfileSchema }), asyncHandler(AgentController.updateProfile));
router.post('/:userId/status', canManage, validate({ body: agentStatusSchema }), asyncHandler(AgentController.setStatus));
router.post('/:userId/invite', canManage, validate({ body: agentInviteSchema }), asyncHandler(AgentController.invite));
router.delete('/:userId', canManage, asyncHandler(AgentController.remove));

export const agentRoutes = router;
