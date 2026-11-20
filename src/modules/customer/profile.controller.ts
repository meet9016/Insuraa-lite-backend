/** HTTP handler for the customer app's agency profile (GET /api/v1/customer/profile). */
import { Request, Response } from 'express';
import { ApiResponse } from '../../core/http/apiResponse.js';
import * as ProfileService from './profile.service.js';

export const get = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Your profile', await ProfileService.get());
};
