/**
 * HTTP handlers for super admin user management (/api/v1/platform/users).
 * Calls UserService and formats responses; routes are in user.routes.ts.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { UserService } from './user.service.js';
import { ListUsersQuery } from './user.validation.js';

export class UserController {
  static list = async (req: Request, res: Response): Promise<void> => {
    const r = await UserService.list(req.query as unknown as ListUsersQuery);
    ApiResponse.success(res, 'Users', r.users, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
  };

  static detail = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'User details', await UserService.detail(String(req.params.id)));
  };

  static setStatus = async (req: Request, res: Response): Promise<void> => {
    const user = await UserService.setStatus(String(req.params.id), req.body.status, req.auth!.sub);
    ApiResponse.success(res, `User ${req.body.status === 'blocked' ? 'blocked' : 'unblocked'}`, user);
  };

  static resetPassword = async (req: Request, res: Response): Promise<void> => {
    await UserService.sendPasswordReset(String(req.params.id), req.auth!.sub);
    ApiResponse.success(res, 'A password-reset link has been emailed to the user.');
  };
}
