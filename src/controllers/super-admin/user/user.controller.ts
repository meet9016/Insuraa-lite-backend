import { Request, Response } from 'express';
import { SuperAdminService } from '../../../services/super-admin/super-admin.service.js';
import { ApiResponse } from '../../../utils/apiResponse.js';

export class SuperAdminUserController {
  /**
   * Get all users with filters and pagination
   */
  static getAllUsers = async (req: Request, res: Response): Promise<void> => {
    const page = parseInt(req.query.page as string, 10) || 1;
    const limit = parseInt(req.query.limit as string, 10) || 10;
    const search = req.query.search as string;
    const role = req.query.role as string;
    const isActive = req.query.isActive !== undefined ? req.query.isActive === 'true' : undefined;

    const result = await SuperAdminService.getUsers({
      page,
      limit,
      search,
      role,
      isActive,
    });

    ApiResponse.success(
      res,
      'Users retrieved successfully',
      result.users,
      {
        page: result.page,
        limit: result.limit,
        total: result.total,
        totalPages: result.totalPages,
      }
    );
  };

  /**
   * Get single user by ID
   */
  static getUserById = async (req: Request, res: Response): Promise<void> => {
    const user = await SuperAdminService.getUserById(String(req.params.id));
    ApiResponse.success(res, 'User retrieved successfully', user);
  };

  /**
   * Create new user or admin
   */
  static createUser = async (req: Request, res: Response): Promise<void> => {
    const user = await SuperAdminService.createUser(req.body);
    ApiResponse.created(res, 'User created successfully by Super Admin', user);
  };

  /**
   * Update user details
   */
  static updateUser = async (req: Request, res: Response): Promise<void> => {
    const updated = await SuperAdminService.updateUser(String(req.params.id), req.body);
    ApiResponse.success(res, 'User updated successfully', updated);
  };

  /**
   * Activate or suspend user
   */
  static toggleStatus = async (req: Request, res: Response): Promise<void> => {
    const currentAdminId = req.user!._id.toString();
    const updated = await SuperAdminService.toggleUserStatus(
      String(req.params.id),
      req.body.isActive,
      currentAdminId
    );
    ApiResponse.success(
      res,
      `User ${req.body.isActive ? 'activated' : 'suspended'} successfully`,
      updated
    );
  };

  /**
   * Reset user password
   */
  static resetPassword = async (req: Request, res: Response): Promise<void> => {
    await SuperAdminService.resetUserPassword(String(req.params.id), req.body.newPassword);
    ApiResponse.success(res, 'User password reset successfully');
  };

  /**
   * Delete user
   */
  static deleteUser = async (req: Request, res: Response): Promise<void> => {
    const currentAdminId = req.user!._id.toString();
    await SuperAdminService.deleteUser(String(req.params.id), currentAdminId);
    ApiResponse.success(res, 'User deleted successfully');
  };
}

