/**
 * HTTP handlers for the Agent Master (/api/v1/app/agents). Tenant and actor come from
 * tenantContext; rules live in AgentService. :userId is the agent id (agent.directory.ts).
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as AgentService from './agent.service.js';
import { ListAgentsQuery } from './agent.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);
const inviterOf = (req: Request) => ({ userId: actor(req), role: req.membership!.role, name: req.user!.name, actorKind: 'user' as const });
const agentId = (req: Request) => String(req.params.userId);

export const list = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Agents', await AgentService.list(validatedQuery<ListAgentsQuery>(req)));
};
export const options = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Active agents', await AgentService.options());
};
export const myDashboard = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Your business', await AgentService.myDashboard());
};
export const get = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Agent', await AgentService.get(agentId(req)));
};
export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, req.body.sendInvite ? 'Sub-agent created and login invitation sent' : 'Sub-agent created', await AgentService.create(req.body, inviterOf(req)));
};
export const invite = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Login invitation sent', await AgentService.invite(agentId(req), req.body.email, inviterOf(req)));
};
export const updateProfile = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Agent saved', await AgentService.updateProfile(agentId(req), req.body, actor(req)));
};
export const setStatus = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, req.body.status === 'active' ? 'Agent activated' : 'Agent deactivated', await AgentService.setStatus(agentId(req), req.body.status, actor(req)));
};
export const remove = async (req: Request, res: Response): Promise<void> => {
  await AgentService.remove(agentId(req), actor(req));
  ApiResponse.success(res, 'Agent deleted', null);
};
