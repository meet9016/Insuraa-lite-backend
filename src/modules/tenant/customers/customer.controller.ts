/**
 * HTTP handlers for tenant-scoped customers (/api/v1/app/customers).
 * Calls CustomerService and formats responses; tenant filtering happens in the model plugin.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as CustomerService from './customer.service.js';
import { ListCustomersQuery } from './customer.validation.js';

export const create = async (req: Request, res: Response): Promise<void> => {
  const customer = await CustomerService.create(req.body, new Types.ObjectId(req.auth!.sub));
  ApiResponse.created(res, 'Customer created successfully', customer);
};

export const list = async (req: Request, res: Response): Promise<void> => {
  const result = await CustomerService.list(validatedQuery<ListCustomersQuery>(req));
  ApiResponse.success(res, 'Customers retrieved successfully', result.customers, {
    page: result.page,
    limit: result.limit,
    total: result.total,
    totalPages: result.totalPages,
  });
};

export const getById = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Customer retrieved successfully', await CustomerService.getById(String(req.params.id)));
};

export const update = async (req: Request, res: Response): Promise<void> => {
  const customer = await CustomerService.update(String(req.params.id), req.body);
  ApiResponse.success(res, 'Customer updated successfully', customer);
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  await CustomerService.remove(String(req.params.id));
  ApiResponse.success(res, 'Customer deleted successfully');
};
