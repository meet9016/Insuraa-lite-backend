/**
 * HTTP handlers for the staff directory (/api/v1/app/staff). Tenant and actor come from
 * tenantContext; rules live in StaffService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { StaffService } from './staff.service.js';

export class StaffController {
  static list = async (_req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Staff', await StaffService.list());
  };

  static get = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Staff member', await StaffService.get(String(req.params.userId)));
  };

  static updateProfile = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Profile saved', await StaffService.upsertProfile(String(req.params.userId), req.body, new Types.ObjectId(req.auth!.sub)));
  };
}
