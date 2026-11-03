/**
 * HTTP handlers for the super admin client endpoints (/api/v1/platform/tenants).
 *
 * Reads validated input from the request, calls TenantService, and formats the response.
 * No database access here; routes are in tenant.routes.ts.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { ApiError } from '../../../core/http/apiError.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as TenantService from './tenant.service.js';
import * as TenantLifecycleService from './tenantLifecycle.service.js';
import * as TenantDeletionService from './tenantDeletion.service.js';
import * as TenantOnboardingService from './tenantOnboarding.service.js';
import * as TenantAdminService from './tenantAdmin.service.js';
import * as AtlasAdminService from '../atlas/atlasAdmin.service.js';
import * as ProvisioningService from '../atlas/provisioning.service.js';
import { ListTenantsQuery, TenantAuditQuery } from './tenant.validation.js';

const actorId = (req: Request) => new Types.ObjectId(req.auth!.sub);

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await TenantService.list(validatedQuery<ListTenantsQuery>(req));
  ApiResponse.success(res, 'Clients', r.tenants, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const create = async (req: Request, res: Response): Promise<void> => {
  const result = await TenantOnboardingService.createClient(req.body, { id: actorId(req), name: req.user!.name });
  ApiResponse.created(res, 'Client created. The owner has been invited by email.', result);
};

export const detail = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Client details', await TenantService.detail(String(req.params.id)));
};

export const updateStatus = async (req: Request, res: Response): Promise<void> => {
  const id = String(req.params.id);
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid client id.');
  const actor = { kind: 'user' as const, id: req.auth!.sub };
  const tenant = req.body.status === 'suspended' ? await TenantLifecycleService.suspend(id, req.body.reason, actor) : await TenantLifecycleService.reactivate(id, actor);
  ApiResponse.success(res, req.body.status === 'suspended' ? 'Client suspended' : 'Client reactivated', TenantService.toPublic(tenant));
};

export const infrastructure = async (req: Request, res: Response): Promise<void> => {
  if (!Types.ObjectId.isValid(String(req.params.id))) throw ApiError.badRequest('Invalid client id.');
  ApiResponse.success(res, 'Client infrastructure', await AtlasAdminService.tenantInfrastructure(new Types.ObjectId(String(req.params.id))));
};

export const provision = async (req: Request, res: Response): Promise<void> => {
  if (!Types.ObjectId.isValid(String(req.params.id))) throw ApiError.badRequest('Invalid client id.');
  const { job, created } = await ProvisioningService.requestProvisioning(new Types.ObjectId(String(req.params.id)), { kind: 'user', id: req.auth!.sub });
  ApiResponse.success(res, created ? 'Provisioning started' : 'Provisioning already requested', { jobId: job._id.toString(), status: job.status });
};

export const members = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Members', await TenantAdminService.members(String(req.params.id)));
};

export const setMembershipStatus = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Membership updated', await TenantAdminService.setMembershipStatus(String(req.params.id), String(req.params.membershipId), req.body.status, req.auth!.sub));
};

export const invitations = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Invitations', await TenantAdminService.invitations(String(req.params.id)));
};

export const resendInvitation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Invitation sent again', await TenantAdminService.resendInvitation(String(req.params.id), String(req.params.invitationId), { id: req.auth!.sub, name: req.user!.name }));
};

export const revokeInvitation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Invitation revoked', await TenantAdminService.revokeInvitation(String(req.params.id), String(req.params.invitationId), req.auth!.sub));
};

export const extendTrial = async (req: Request, res: Response): Promise<void> => {
  const id = String(req.params.id);
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid client id.');
  const tenant = await TenantLifecycleService.extendTrial(id, req.body.days, { kind: 'user', id: req.auth!.sub });
  ApiResponse.success(res, 'Trial extended', TenantService.toPublic(tenant));
};

/** The client's audit entries, newest first (metadata is already redacted when stored). */
export const audit = async (req: Request, res: Response): Promise<void> => {
  const id = String(req.params.id);
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid client id.');
  const q = validatedQuery<TenantAuditQuery>(req);
  ApiResponse.success(res, 'Client audit trail', await TenantService.auditTrail(id, q.category, q.limit));
};

/** Starts the permanent deletion (cleanup-eligible clients only, typed confirmation). */
export const requestDeletion = async (req: Request, res: Response): Promise<void> => {
  const tenant = await TenantDeletionService.request(String(req.params.id), req.body.confirmName, req.auth!.sub);
  ApiResponse.success(res, 'Deletion started. It continues in the background.', { lifecycleState: tenant.lifecycle.state, deletion: tenant.lifecycle.deletion });
};

export const retryDeletion = async (req: Request, res: Response): Promise<void> => {
  const tenant = await TenantDeletionService.retry(String(req.params.id), req.auth!.sub);
  ApiResponse.success(res, 'Deletion queued again', { lifecycleState: tenant.lifecycle.state, deletion: tenant.lifecycle.deletion });
};

export const assignPlan = async (req: Request, res: Response): Promise<void> => {
  const subscription = await TenantService.assignPlan(String(req.params.id), req.body, actorId(req));
  ApiResponse.success(res, 'Plan activated', subscription);
};
