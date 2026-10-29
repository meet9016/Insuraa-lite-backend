import { Request, Response } from 'express';
import { DashboardService } from './dashboard.service.js';
import { ApiResponse } from '../../utils/apiResponse.js';

export class DashboardController {
  static getMetrics = async (_req: Request, res: Response): Promise<void> => {
    const metrics = await DashboardService.getMetrics();
    ApiResponse.success(res, 'Dashboard metrics retrieved successfully', metrics);
  };
}

