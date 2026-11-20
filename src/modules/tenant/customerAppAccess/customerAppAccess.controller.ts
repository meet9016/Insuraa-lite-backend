/** HTTP handlers for staff management of customers' app access (/api/v1/app/customers/:id/...). */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import * as CustomerAppAccessService from './customerAppAccess.service.js';

export const status = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'App access', await CustomerAppAccessService.status(String(req.params.id)));
};

export const invite = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Invitation sent', await CustomerAppAccessService.invite(String(req.params.id), req.body, req.user!._id));
};

export const revokeInvitation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Invitation revoked', await CustomerAppAccessService.revokeInvitation(String(req.params.id), String(req.params.invitationId), req.user!._id));
};

export const revokeAccess = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'App access revoked', await CustomerAppAccessService.revokeAccess(String(req.params.id), req.user!._id));
};
