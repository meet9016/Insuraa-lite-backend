/**
 * HTTP handlers for claims (/api/v1/app/claims). Tenant, actor and permissions come from
 * tenantContext; rules live in ClaimService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { ClaimService } from './claim.service.js';
import { ListClaimsQuery } from './claim.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

export class ClaimController {
  static create = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.created(res, 'Claim submitted', await ClaimService.create(req.body, actor(req)));
  };

  static list = async (req: Request, res: Response): Promise<void> => {
    const r = await ClaimService.list(req.query as unknown as ListClaimsQuery);
    ApiResponse.success(res, 'Claims', r.claims, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
  };

  static get = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Claim', await ClaimService.getById(String(req.params.id)));
  };

  static update = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Claim updated', await ClaimService.update(String(req.params.id), req.body, actor(req)));
  };

  static changeStatus = async (req: Request, res: Response): Promise<void> => {
    const canDecide = req.permissions?.includes('claims.decide') ?? false;
    ApiResponse.success(res, 'Claim status changed', await ClaimService.changeStatus(String(req.params.id), req.body, actor(req), canDecide));
  };
}
