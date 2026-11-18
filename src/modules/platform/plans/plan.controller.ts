/**
 * HTTP handlers for super admin plan management (/api/v1/platform/plans).
 * Calls PlanService and formats responses; routes are in plan.routes.ts.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import * as BillingService from '../billing/billing.service.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import * as PlanService from './plan.service.js';

export const list = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Plans', await PlanService.listAll());
};

export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Plan created', await PlanService.create(req.body));
};

/** Gives the plan's current policy credits to the clients already on it ({ apply: false } = preview). */
export const applyCredits = async (req: Request, res: Response): Promise<void> => {
  const id = String(req.params.id);
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid plan id.');
  const result = await BillingService.applyPlanCredits(id, { apply: (req.body as { apply: boolean }).apply, actorId: req.auth?.sub ? new Types.ObjectId(req.auth.sub) : null });
  ApiResponse.success(res, result.applied ? 'Policy credits applied' : 'Preview', result);
};

export const update = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Plan updated', await PlanService.update(String(req.params.id), req.body));
};
