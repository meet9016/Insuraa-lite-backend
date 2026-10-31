import { Request, Response } from 'express';
import { CustomerService } from '../../services/customer.service.js';
import { ApiResponse } from '../../utils/apiResponse.js';
import { ApiError } from '../../utils/apiError.js';

export class CustomerController {
  static createCustomer = async (req: Request, res: Response): Promise<void> => {
    if (!req.user?._id) {
      throw ApiError.unauthorized('User not authenticated');
    }

    const customer = await CustomerService.createCustomer(
      req.body,
      req.user._id.toString(),
      req.tenantModels?.Customer
    );
    ApiResponse.created(res, 'Customer created successfully', customer);
  };

  static getCustomers = async (req: Request, res: Response): Promise<void> => {
    const page = parseInt(req.query.page as string, 10) || 1;
    const limit = parseInt(req.query.limit as string, 10) || 10;
    const search = req.query.search as string;
    const status = req.query.status as string;

    const result = await CustomerService.getCustomers(
      { page, limit, search, status },
      req.tenantModels?.Customer
    );

    ApiResponse.success(res, 'Customers retrieved successfully', result.customers, {
      page,
      limit,
      total: result.total,
      totalPages: result.totalPages,
    });
  };

  static getCustomerById = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const customer = await CustomerService.getCustomerById(id, req.tenantModels?.Customer);
    ApiResponse.success(res, 'Customer retrieved successfully', customer);
  };

  static updateCustomer = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const customer = await CustomerService.updateCustomer(
      id,
      req.body,
      req.tenantModels?.Customer
    );
    ApiResponse.success(res, 'Customer updated successfully', customer);
  };

  static deleteCustomer = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    await CustomerService.deleteCustomer(id, req.tenantModels?.Customer);
    ApiResponse.success(res, 'Customer deleted successfully');
  };
}
