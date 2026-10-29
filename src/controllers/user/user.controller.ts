import { Request, Response } from 'express';
import { UserService } from '../../services/user.service.js';
import { ApiResponse } from '../../utils/apiResponse.js';

export class UserController {
  static getAllUsers = async (req: Request, res: Response): Promise<void> => {
    const page = parseInt(req.query.page as string, 10) || 1;
    const limit = parseInt(req.query.limit as string, 10) || 10;
    const search = req.query.search as string;
    const role = req.query.role as string;

    const result = await UserService.getAllUsers({ page, limit, search, role });

    ApiResponse.success(
      res,
      'Users retrieved successfully',
      result.users,
      {
        page,
        limit,
        total: result.total,
        totalPages: result.totalPages,
      }
    );
  };

  static getUserById = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const user = await UserService.getUserById(id);
    ApiResponse.success(res, 'User retrieved successfully', user);
  };

  static updateUser = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const updated = await UserService.updateUser(id, req.body);
    ApiResponse.success(res, 'User updated successfully', updated);
  };

  static deleteUser = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    await UserService.deleteUser(id);
    ApiResponse.success(res, 'User deleted successfully');
  };
}

