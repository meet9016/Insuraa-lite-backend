/**
 * HTTP handlers for GET /api/v1/platform/dashboard and GET /api/v1/platform/system.
 * Calls DashboardService and formats responses.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../core/http/apiResponse.js';
import * as DashboardService from './dashboard.service.js';

export const dashboard = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Platform dashboard', await DashboardService.getDashboard());
};

export const system = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'System info', await DashboardService.getSystemInfo());
};
