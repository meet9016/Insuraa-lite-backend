import { Request, Response } from 'express';
import { TenantService } from '../services/tenant.service.js';
import { ApiResponse } from '../utils/apiResponse.js';
import { ApiError } from '../utils/apiError.js';
import { env } from '../config/env.js';

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge: 30 * 24 * 60 * 60 * 1000,
};

export class TenantController {
  /**
   * Register a new Tenant with dedicated Atlas Project & Cluster
   */
  static registerTenant = async (req: Request, res: Response): Promise<void> => {
    const { user, tenant, tokens } = await TenantService.registerTenant(req.body);

    res.cookie('accessToken', tokens.accessToken, COOKIE_OPTIONS);
    res.cookie('refreshToken', tokens.refreshToken, COOKIE_OPTIONS);

    ApiResponse.created(
      res,
      'Tenant registered successfully. Your dedicated MongoDB Atlas Project & Cluster are being provisioned.',
      {
        user,
        tenant: {
          tenantId: tenant.tenantId,
          organizationName: tenant.organizationName,
          status: tenant.status,
          progress: tenant.progress,
          statusMessage: tenant.statusMessage,
          clusterInfo: tenant.clusterInfo,
        },
        tokens,
        statusCheckUrl: `/api/v1/tenants/status/${tenant.tenantId}`,
      }
    );
  };

  /**
   * Check provisioning status & progress of a tenant
   */
  static getTenantStatus = async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.params.tenantId as string;
    if (!tenantId) {
      throw ApiError.badRequest('Tenant ID is required.');
    }

    const tenant = await TenantService.getTenantStatus(tenantId);
    ApiResponse.success(res, 'Tenant status retrieved successfully', {
      tenantId: tenant.tenantId,
      organizationName: tenant.organizationName,
      status: tenant.status,
      progress: tenant.progress,
      statusMessage: tenant.statusMessage,
      atlasProjectId: tenant.atlasProjectId,
      atlasClusterName: tenant.atlasClusterName,
      clusterInfo: tenant.clusterInfo,
      errorMessage: tenant.errorMessage,
      createdAt: tenant.createdAt,
      updatedAt: tenant.updatedAt,
    });
  };

  /**
   * List all tenants (Super Admin only)
   */
  static listTenants = async (req: Request, res: Response): Promise<void> => {
    const page = parseInt(req.query.page as string, 10) || 1;
    const limit = parseInt(req.query.limit as string, 10) || 10;
    const search = req.query.search as string;
    const status = req.query.status as string;

    const result = await TenantService.listTenants({ page, limit, search, status });

    ApiResponse.success(res, 'Tenants list retrieved successfully', result.tenants, {
      page,
      limit,
      total: result.total,
      totalPages: result.totalPages,
    });
  };

  /**
   * Retry failed provisioning
   */
  static retryProvisioning = async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.params.tenantId as string;
    const tenant = await TenantService.retryProvisioning(tenantId);
    ApiResponse.success(res, 'Tenant provisioning retry initiated', {
      tenantId: tenant.tenantId,
      status: tenant.status,
      progress: tenant.progress,
      statusMessage: tenant.statusMessage,
    });
  };

  /**
   * Delete tenant & Atlas resources (Super Admin only)
   */
  static deleteTenant = async (req: Request, res: Response): Promise<void> => {
    const tenantId = req.params.tenantId as string;
    await TenantService.deleteTenant(tenantId);
    ApiResponse.success(res, `Tenant ${tenantId} and Atlas resources deleted successfully.`);
  };
}

