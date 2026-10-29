import { Request, Response } from 'express';
import { PolicyService } from './policy.service.js';
import { ApiResponse } from '../../utils/apiResponse.js';
import { ApiError } from '../../utils/apiError.js';

export class PolicyController {
  static createPolicy = async (req: Request, res: Response): Promise<void> => {
    if (!req.user?._id) {
      throw ApiError.unauthorized('User not authenticated');
    }

    const policy = await PolicyService.createPolicy(req.body, req.user._id.toString());
    ApiResponse.created(res, 'Policy created successfully', policy);
  };

  static getPolicies = async (req: Request, res: Response): Promise<void> => {
    const page = parseInt(req.query.page as string, 10) || 1;
    const limit = parseInt(req.query.limit as string, 10) || 10;
    const search = req.query.search as string;
    const status = req.query.status as string;
    const policyType = req.query.policyType as string;
    const customerId = req.query.customerId as string;

    const result = await PolicyService.getPolicies({
      page,
      limit,
      search,
      status,
      policyType,
      customerId,
    });

    ApiResponse.success(res, 'Policies retrieved successfully', result.policies, {
      page,
      limit,
      total: result.total,
      totalPages: result.totalPages,
    });
  };

  static getPolicyById = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const policy = await PolicyService.getPolicyById(id);
    ApiResponse.success(res, 'Policy retrieved successfully', policy);
  };

  static updatePolicy = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const policy = await PolicyService.updatePolicy(id, req.body);
    ApiResponse.success(res, 'Policy updated successfully', policy);
  };

  static deletePolicy = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    await PolicyService.deletePolicy(id);
    ApiResponse.success(res, 'Policy deleted successfully');
  };

  static getExpiring = async (req: Request, res: Response): Promise<void> => {
    const days = parseInt(req.query.days as string, 10) || 30;
    const policies = await PolicyService.getExpiringPolicies(days);
    ApiResponse.success(res, 'Expiring policies retrieved successfully', policies);
  };
}
