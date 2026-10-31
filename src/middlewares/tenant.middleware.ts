import { Request, Response, NextFunction } from 'express';
import { Tenant, TenantStatus } from '../models/tenant.model.js';
import { TenantConnectionService } from '../services/tenant-connection.service.js';
import { ApiError } from '../utils/apiError.js';
import { ApiResponse } from '../utils/apiResponse.js';

export const requireTenant = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const tenantId =
      (req.headers['x-tenant-id'] as string) ||
      req.user?.tenantId ||
      (req.query.tenantId as string);

    if (!tenantId) {
      throw ApiError.badRequest(
        'Tenant context missing. Please provide the x-tenant-id header.'
      );
    }

    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) {
      throw ApiError.notFound(`Tenant with ID '${tenantId}' not found.`);
    }

    if (!tenant.isActive) {
      throw ApiError.forbidden('Tenant account is deactivated.');
    }

    if (tenant.status !== TenantStatus.READY) {
      ApiResponse.error(
        res,
        `Tenant database is still being provisioned (${tenant.status}). Progress: ${tenant.progress}%`,
        423,
        {
          tenantId: tenant.tenantId,
          status: tenant.status,
          progress: tenant.progress,
          statusMessage: tenant.statusMessage,
          errorMessage: tenant.errorMessage,
        }
      );
      return;
    }

    // Attach tenant and dynamic models bound to their dedicated cluster
    const models = await TenantConnectionService.getTenantModels(tenant.tenantId);
    req.tenant = tenant;
    req.tenantModels = models;

    next();
  } catch (error) {
    next(error);
  }
};

export const optionalTenant = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const tenantId =
      (req.headers['x-tenant-id'] as string) ||
      req.user?.tenantId ||
      (req.query.tenantId as string);

    if (tenantId) {
      const tenant = await Tenant.findOne({ tenantId });
      if (tenant && tenant.status === TenantStatus.READY && tenant.isActive) {
        req.tenant = tenant;
        req.tenantModels = await TenantConnectionService.getTenantModels(tenant.tenantId);
      }
    }

    next();
  } catch {
    // Optional, ignore and proceed
    next();
  }
};

