/**
 * HTTP handlers for Staff Management (/api/v1/platform/staff, super admin only): staff accounts
 * and assigning clients to them. Calls StaffService.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as StaffService from './staff.service.js';
import { ListStaffQuery } from './staff.validation.js';

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await StaffService.list(validatedQuery<ListStaffQuery>(req));
  ApiResponse.success(res, 'Staff', r.staff, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages, periodDays: r.periodDays });
};

export const options = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Staff options', await StaffService.options());
};

export const detail = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Staff member', await StaffService.detail(String(req.params.id)));
};

export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Staff member added', await StaffService.create(req.body, req.auth!.sub));
};

export const update = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Staff member updated', await StaffService.update(String(req.params.id), req.body, req.auth!.sub));
};

export const setStatus = async (req: Request, res: Response): Promise<void> => {
  const staff = await StaffService.setStatus(String(req.params.id), req.body.status, req.auth!.sub);
  ApiResponse.success(res, req.body.status === 'blocked' ? 'Staff member deactivated' : 'Staff member reactivated', staff);
};

export const setPassword = async (req: Request, res: Response): Promise<void> => {
  await StaffService.setTemporaryPassword(String(req.params.id), req.body.password, req.auth!.sub);
  ApiResponse.success(res, 'Temporary password set. The staff member must change it at their next sign-in.');
};

export const assign = async (req: Request, res: Response): Promise<void> => {
  const r = await StaffService.assign(req.body, { id: req.user!._id, name: req.user!.name, isSuperAdmin: true });
  ApiResponse.success(res, req.body.staffId ? 'Clients assigned' : 'Clients unassigned', r);
};
