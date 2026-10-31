/**
 * HTTP handlers for the client's own billing page (/api/v1/app/billing).
 *
 * Plans and billing history for companies with access (online payment is a later phase).
 * Uses BillingService; the tenant comes from req.tenant set by tenantContext.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { BillingService } from '../../platform/billing/billing.service.js';

export class TenantBillingController {
  static overview = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Billing overview', await BillingService.getOverview(req.tenant!));
  };

  static history = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Billing history', await BillingService.listForTenant(req.tenant!._id));
  };
}
