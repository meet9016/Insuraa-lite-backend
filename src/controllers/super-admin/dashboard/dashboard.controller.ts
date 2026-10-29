import { Request, Response } from 'express';
import { SuperAdminService } from '../../../services/super-admin/super-admin.service.js';
import { ApiResponse } from '../../../utils/apiResponse.js';

export class SuperAdminDashboardController {
  /**
   * Get Platform Overview Metrics
   */
  static getStats = async (_req: Request, res: Response): Promise<void> => {
    const stats = await SuperAdminService.getDashboardStats();
    ApiResponse.success(res, 'Super Admin dashboard stats retrieved successfully', stats);
  };
}

