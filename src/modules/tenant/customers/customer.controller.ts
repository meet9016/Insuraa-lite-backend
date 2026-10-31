/**
 * HTTP handlers for tenant-scoped customers (/api/v1/app/customers).
 * Calls CustomerService and formats responses; tenant filtering happens in the model plugin.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { CustomerService } from './customer.service.js';
import { ListCustomersQuery } from './customer.validation.js';

export class CustomerController {
  static create = async (req: Request, res: Response): Promise<void> => {
    const customer = await CustomerService.create(req.body, new Types.ObjectId(req.auth!.sub));
    ApiResponse.created(res, 'Customer created successfully', customer);
  };

  static list = async (req: Request, res: Response): Promise<void> => {
    const result = await CustomerService.list(req.query as unknown as ListCustomersQuery);
    ApiResponse.success(res, 'Customers retrieved successfully', result.customers, {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
    });
  };

  static getById = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Customer retrieved successfully', await CustomerService.getById(String(req.params.id)));
  };

  static update = async (req: Request, res: Response): Promise<void> => {
    const customer = await CustomerService.update(String(req.params.id), req.body);
    ApiResponse.success(res, 'Customer updated successfully', customer);
  };

  static remove = async (req: Request, res: Response): Promise<void> => {
    await CustomerService.remove(String(req.params.id));
    ApiResponse.success(res, 'Customer deleted successfully');
  };
}
