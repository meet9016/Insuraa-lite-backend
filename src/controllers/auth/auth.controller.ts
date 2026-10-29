import { Request, Response } from 'express';
import { AuthService } from '../../services/auth.service.js';
import { ApiResponse } from '../../utils/apiResponse.js';
import { ApiError } from '../../utils/apiError.js';
import { env } from '../../config/env.js';

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge: 30 * 24 * 60 * 60 * 1000,
};

export class AuthController {
  static register = async (req: Request, res: Response): Promise<void> => {
    const { user, tokens } = await AuthService.register(req.body);

    res.cookie('accessToken', tokens.accessToken, COOKIE_OPTIONS);
    res.cookie('refreshToken', tokens.refreshToken, COOKIE_OPTIONS);

    ApiResponse.created(res, 'User registered successfully', {
      user,
      tokens,
    });
  };

  static login = async (req: Request, res: Response): Promise<void> => {
    const { user, tokens } = await AuthService.login(req.body);

    res.cookie('accessToken', tokens.accessToken, COOKIE_OPTIONS);
    res.cookie('refreshToken', tokens.refreshToken, COOKIE_OPTIONS);

    ApiResponse.success(res, 'Login successful', {
      user,
      tokens,
    });
  };

  static refreshToken = async (req: Request, res: Response): Promise<void> => {
    const refreshToken = req.body.refreshToken || req.cookies.refreshToken;
    if (!refreshToken) {
      throw ApiError.badRequest('Refresh token is required');
    }

    const tokens = await AuthService.refreshToken(refreshToken);

    res.cookie('accessToken', tokens.accessToken, COOKIE_OPTIONS);
    res.cookie('refreshToken', tokens.refreshToken, COOKIE_OPTIONS);

    ApiResponse.success(res, 'Token refreshed successfully', tokens);
  };

  static logout = async (req: Request, res: Response): Promise<void> => {
    if (req.user?._id) {
      await AuthService.logout(req.user._id.toString());
    }

    res.clearCookie('accessToken');
    res.clearCookie('refreshToken');

    ApiResponse.success(res, 'Logged out successfully');
  };

  static getMe = async (req: Request, res: Response): Promise<void> => {
    if (!req.user?._id) {
      throw ApiError.unauthorized('Not authenticated');
    }

    const user = await AuthService.getMe(req.user._id.toString());
    ApiResponse.success(res, 'Current user profile retrieved', { user });
  };

  static updateMe = async (req: Request, res: Response): Promise<void> => {
    if (!req.user?._id) {
      throw ApiError.unauthorized('Not authenticated');
    }

    const updatedUser = await AuthService.updateMe(req.user._id.toString(), req.body);
    ApiResponse.success(res, 'Profile updated successfully', { user: updatedUser });
  };

  static changePassword = async (req: Request, res: Response): Promise<void> => {
    if (!req.user?._id) {
      throw ApiError.unauthorized('Not authenticated');
    }

    await AuthService.changePassword(req.user._id.toString(), req.body);
    ApiResponse.success(res, 'Password changed successfully');
  };
}

