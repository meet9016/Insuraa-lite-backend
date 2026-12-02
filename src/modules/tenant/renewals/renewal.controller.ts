/**
 * HTTP handlers for the premium calendar (/api/v1/app/renewals). Rules live in RenewalService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { indiaDay, sendCsv } from '../../../core/http/csv.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as RenewalService from './renewal.service.js';
import * as RenewalBulk from './renewalBulk.service.js';
import { RenewalFilters, RenewalListQuery } from './renewal.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

export const bulkStage = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Renewals updated', await RenewalBulk.setStage(req.body, actor(req)));
};
export const bulkAgent = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Agents assigned', await RenewalBulk.assignAgent(req.body.policyIds, req.body.agentId, actor(req)));
};
export const remind = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Reminders', await RenewalBulk.remind(req.body, actor(req)));
};
export const overview = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Premium calendar', await RenewalService.overview(validatedQuery<RenewalFilters>(req)));
};
export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await RenewalService.list(validatedQuery<RenewalListQuery>(req));
  ApiResponse.success(res, 'Renewals', r.rows, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};
export const month = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Month', await RenewalService.month(validatedQuery<RenewalFilters & { month: string }>(req)));
};
export const exportCsv = async (req: Request, res: Response): Promise<void> => {
  const { rows, truncated } = await RenewalService.exportRows(validatedQuery<RenewalListQuery>(req));
  sendCsv(res, `premium-calendar-${indiaDay(new Date())}.csv`, rows, truncated);
};
export const ofPolicy = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Renewal', await RenewalService.ofPolicy(String(req.params.id)));
};
export const setStage = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Renewal updated', await RenewalService.setStage(String(req.params.id), req.body, new Types.ObjectId(req.auth!.sub)));
};
