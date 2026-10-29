import { Request, Response } from 'express';
import { SuperAdminService } from '../../../services/super-admin/super-admin.service.js';
import { ApiResponse } from '../../../utils/apiResponse.js';

export class SuperAdminCustomerController {
  /**
   * Get all customers across all agents
   */
  static getAllCustomers = async (req: Request, res: Response): Promise<void> => {
    const page = parseInt(req.query.page as string, 10) || 1;
    const limit = parseInt(req.query.limit as string, 10) || 10;
    const search = req.query.search as string;
    const status = req.query.status as string;
    const agentId = req.query.agentId as string;

    const result = await SuperAdminService.getCustomers({
      page,
      limit,
      search,
      status,
      agentId,
    });

    ApiResponse.success(
      res,
      'Customers retrieved successfully',
      result.customers,
      {
        page: result.page,
        limit: result.limit,
        total: result.total,
        totalPages: result.totalPages,
      }
    );
  };
}

