import { Request, Response } from 'express';
import { SuperAdminService } from '../../../services/super-admin/super-admin.service.js';
import { ApiResponse } from '../../../utils/apiResponse.js';
import { env } from '../../../config/env.js';

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge: 30 * 24 * 60 * 60 * 1000,
};

export class SuperAdminAuthController {
  /**
   * Super Admin Login
   */
  static login = async (req: Request, res: Response): Promise<void> => {
    const { user, tokens } = await SuperAdminService.login(req.body);

    res.cookie('superadmin_accessToken', tokens.accessToken, COOKIE_OPTIONS);
    res.cookie('superadmin_refreshToken', tokens.refreshToken, COOKIE_OPTIONS);

    ApiResponse.success(res, 'Super Admin logged in successfully', {
      user,
      tokens,
    });
  };

  /**
   * Super Admin Profile
   */
  static getMe = async (req: Request, res: Response): Promise<void> => {
    const user = await SuperAdminService.getMe(req.user!._id.toString());
    ApiResponse.success(res, 'Super Admin profile retrieved successfully', user);
  };

  /**
   * Super Admin Logout
   */
  static logout = async (_req: Request, res: Response): Promise<void> => {
    res.clearCookie('superadmin_accessToken', COOKIE_OPTIONS);
    res.clearCookie('superadmin_refreshToken', COOKIE_OPTIONS);
    ApiResponse.success(res, 'Super Admin logged out successfully');
  };
}

