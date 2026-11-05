/**
 * HTTP handlers for tenant-scoped customers (/api/v1/app/customers).
 * Calls CustomerService and formats responses; tenant filtering happens in the model plugin.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as CustomerService from './customer.service.js';
import * as CustomerBook from './customerBook.service.js';
import { duplicatePairs } from './customerMatch.js';
import * as PortalService from '../portal/portal.service.js';
import { BookQuery } from './customerBook.service.js';
import { ListCustomersQuery } from './customer.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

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
  const customer = await CustomerService.update(String(req.params.id), req.body, actor(req));
  ApiResponse.success(res, 'Customer updated successfully', customer);
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  await CustomerService.remove(String(req.params.id));
  ApiResponse.success(res, 'Customer deleted successfully');
};

export const bookSummary = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Customer book', await CustomerBook.summary());
};
export const book = async (req: Request, res: Response): Promise<void> => {
  const r = await CustomerBook.directory(validatedQuery<BookQuery>(req));
  ApiResponse.success(res, 'Customers', r.customers, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};
export const profile = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Customer profile', await CustomerBook.profile(String(req.params.id)));
};
export const duplicates = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Possible duplicates', await CustomerService.duplicatesOf(String(req.params.id)));
};
export const allDuplicates = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Possible duplicates', await duplicatePairs());
};
export const checkDuplicates = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Possible duplicates', await CustomerService.checkDuplicates(req.body));
};
export const merge = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Customers merged', await CustomerService.merge(String(req.params.id), req.body.intoId, actor(req)));
};
export const portalLinks = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Portal links', await PortalService.list(req.params.id ? String(req.params.id) : undefined));
};
export const createPortalLink = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Portal link created', await PortalService.create(String(req.params.id), req.body, actor(req)));
};
export const revokePortalLink = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Portal link revoked', await PortalService.revoke(String(req.params.linkId), actor(req)));
};
