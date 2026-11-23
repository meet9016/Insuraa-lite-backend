/**
 * HTTP handlers for the current tenant's team (/api/v1/app/team): members, invitations,
 * roles, permission overrides and removal.
 *
 * The tenant and the acting user's role and permissions come from tenantContext (req.tenant,
 * req.membership, req.permissions), never from the request. Business rules live in TeamService
 * and InvitationService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import * as InvitationService from '../../platform/invitations/invitation.service.js';
import * as TeamService from './team.service.js';
import { TeamActor } from './team.service.js';

const actorOf = (req: Request): TeamActor => ({ id: new Types.ObjectId(req.auth!.sub), role: req.membership!.role, permissions: req.permissions ?? [] });
const inviterOf = (req: Request) => ({ userId: new Types.ObjectId(req.auth!.sub), role: req.membership!.role, name: req.user!.name, actorKind: 'user' as const, permissions: req.permissions ?? [] });

export const list = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Team members', await TeamService.list(req.tenant!._id, (req.permissions ?? []).includes('staff.read')));
};

export const permissionCatalog = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Permission catalogue', TeamService.permissionCatalog());
};

export const listInvitations = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Invitations', await InvitationService.list(req.tenant!._id));
};

export const invite = async (req: Request, res: Response): Promise<void> => {
  const invitation = await InvitationService.create(req.tenant!._id, inviterOf(req), req.body);
  ApiResponse.created(res, 'Invitation sent', invitation);
};

export const resendInvitation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Invitation sent again', await InvitationService.resend(req.tenant!._id, String(req.params.invitationId), inviterOf(req)));
};

export const revokeInvitation = async (req: Request, res: Response): Promise<void> => {
  const result = await InvitationService.revoke(req.tenant!._id, String(req.params.invitationId), { userId: new Types.ObjectId(req.auth!.sub), actorKind: 'user' });
  ApiResponse.success(res, 'Invitation revoked', result);
};

export const changeRole = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Role updated', await TeamService.changeRole(req.tenant!._id, actorOf(req), String(req.params.membershipId), req.body.role));
};

export const updatePermissions = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Permissions updated', await TeamService.updatePermissions(req.tenant!._id, actorOf(req), String(req.params.membershipId), req.body));
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  await TeamService.remove(req.tenant!._id, actorOf(req), String(req.params.membershipId));
  ApiResponse.success(res, 'Team member removed');
};
