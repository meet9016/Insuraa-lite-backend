/**
 * HTTP handlers for commissions (/api/v1/app/commissions). Tenant and actor come from
 * tenantContext; rules and calculations live in CommissionService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import { sendCsv } from '../../../core/http/csv.js';
import * as CommissionService from './commission.service.js';
import { CommissionFilters, ListCommissionsQuery } from './commission.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await CommissionService.list(validatedQuery<ListCommissionsQuery>(req));
  ApiResponse.success(res, 'Commissions', { commissions: r.commissions, totals: r.totals }, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const byAgent = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission by agent', await CommissionService.byAgent(validatedQuery<CommissionFilters>(req)));
};

export const exportCsv = async (req: Request, res: Response): Promise<void> => {
  const { rows, truncated } = await CommissionService.exportRows(validatedQuery<CommissionFilters>(req));
  sendCsv(res, `commissions-${new Date().toISOString().slice(0, 10)}.csv`, rows, truncated);
};

export const forPolicy = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy commissions', await CommissionService.forPolicy(String(req.params.policyId)));
};

export const get = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission', await CommissionService.get(String(req.params.id)));
};

export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Commission added', await CommissionService.create(req.body, actor(req)));
};

export const update = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission updated', await CommissionService.update(String(req.params.id), req.body, actor(req)));
};

export const changeStatus = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission status changed', await CommissionService.changeStatus(String(req.params.id), req.body, actor(req)));
};
