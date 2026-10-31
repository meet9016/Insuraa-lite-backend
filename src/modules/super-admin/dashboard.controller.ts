/**
 * HTTP handlers for GET /api/v1/platform/dashboard and GET /api/v1/platform/system.
 * Calls DashboardService and formats responses.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../core/http/apiResponse.js';
import { DashboardService } from './dashboard.service.js';

export class DashboardController {
  static dashboard = async (_req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Platform dashboard', await DashboardService.getDashboard());
  };

  static system = async (_req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'System info', await DashboardService.getSystemInfo());
  };
}
