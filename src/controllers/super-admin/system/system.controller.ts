import { Request, Response } from 'express';
import { SuperAdminService } from '../../../services/super-admin/super-admin.service.js';
import { ApiResponse } from '../../../utils/apiResponse.js';

export class SuperAdminSystemController {
  /**
   * Get detailed system and database info
   */
  static getSystemInfo = async (_req: Request, res: Response): Promise<void> => {
    const info = await SuperAdminService.getSystemInfo();
    ApiResponse.success(res, 'System info retrieved successfully', info);
  };
}

