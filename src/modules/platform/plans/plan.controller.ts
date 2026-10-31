/**
 * HTTP handlers for super admin plan management (/api/v1/platform/plans).
 * Calls PlanService and formats responses; routes are in plan.routes.ts.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { PlanService } from './plan.service.js';

export class PlanController {
  static list = async (_req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Plans', await PlanService.listAll());
  };

  static create = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.created(res, 'Plan created', await PlanService.create(req.body));
  };

  static update = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Plan updated', await PlanService.update(String(req.params.id), req.body));
  };
}
