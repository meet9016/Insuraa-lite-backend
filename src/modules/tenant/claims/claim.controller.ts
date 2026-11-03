/**
 * HTTP handlers for claims (/api/v1/app/claims). Tenant, actor and permissions come from
 * tenantContext; rules live in ClaimService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as ClaimService from './claim.service.js';
import { ListClaimsQuery } from './claim.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Claim submitted', await ClaimService.create(req.body, actor(req)));
};

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await ClaimService.list(validatedQuery<ListClaimsQuery>(req));
  ApiResponse.success(res, 'Claims', r.claims, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const get = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Claim', await ClaimService.getById(String(req.params.id)));
};

export const update = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Claim updated', await ClaimService.update(String(req.params.id), req.body, actor(req)));
};

export const changeStatus = async (req: Request, res: Response): Promise<void> => {
  const canDecide = req.permissions?.includes('claims.decide') ?? false;
  ApiResponse.success(res, 'Claim status changed', await ClaimService.changeStatus(String(req.params.id), req.body, actor(req), canDecide));
};
