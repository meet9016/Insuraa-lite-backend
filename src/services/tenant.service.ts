import { User, IUser } from '../models/user.model.js';
import { Tenant, ITenant, TenantStatus } from '../models/tenant.model.js';
import { UserRole } from '../constants/roles.js';
import { ApiError } from '../utils/apiError.js';
import { generateTenantSlug } from '../utils/encryption.js';
import {
  generateAccessToken,
  generateRefreshToken,
  JwtUserPayload,
} from '../utils/jwt.js';
import { AtlasProvisioningService } from './atlas-provisioning.service.js';
import { RegisterTenantInput } from '../validations/tenant.validation.js';

export interface TenantAuthTokens {
  accessToken: string;
  refreshToken: string;
}

export class TenantService {
  /**
   * Register a new Tenant, create Master User & Tenant records,
   * and automatically trigger asynchronous Atlas Project & Cluster provisioning.
   */
  static async registerTenant(input: RegisterTenantInput): Promise<{
    user: IUser;
    tenant: ITenant;
    tokens: TenantAuthTokens;
  }> {
    // 1. Check if email is already registered in Master DB
    const existingUser = await User.findOne({ email: input.email.toLowerCase() });
    if (existingUser) {
      throw ApiError.conflict('An account with this email already exists.');
    }

    // 2. Generate unique Tenant identifier
    let tenantId = generateTenantSlug(input.organizationName);
    while (await Tenant.findOne({ tenantId })) {
      tenantId = generateTenantSlug(input.organizationName);
    }

    // 3. Create Tenant Admin in Master DB (Project 0)
    const user = new User({
      name: input.name,
      email: input.email.toLowerCase(),
      password: input.password,
      role: UserRole.ADMIN,
      phone: input.phone,
      tenantId,
      isActive: true,
    });
    await user.save();

    // 4. Create Tenant Record in Master DB (Project 0)
    const tenant = new Tenant({
      tenantId,
      organizationName: input.organizationName,
      adminUserId: user._id,
      adminEmail: user.email,
      status: TenantStatus.PENDING,
      progress: 5,
      statusMessage: 'Registration complete. Dedicated Atlas resources queued for provisioning...',
      clusterInfo: {
        provider: input.preferredProvider || 'AWS',
        region: input.preferredRegion || 'AP_SOUTH_1',
        tier: 'M0',
      },
    });
    await tenant.save();

    // 5. Generate Auth Tokens with tenantId in payload
    const payload: JwtUserPayload & { tenantId: string } = {
      userId: user._id.toString(),
      email: user.email,
      role: user.role,
      tenantId,
    };

    const accessToken = generateAccessToken(payload);
    const refreshToken = generateRefreshToken(payload);

    user.refreshToken = refreshToken;
    await user.save();

    // 6. Launch Automatic Atlas Infrastructure Provisioning in Background
    setImmediate(() => {
      AtlasProvisioningService.provisionTenant(tenantId).catch((err) => {
        console.error(`❌ Background provisioning failed for ${tenantId}:`, err);
      });
    });

    return {
      user,
      tenant,
      tokens: { accessToken, refreshToken },
    };
  }

  /**
   * Get provisioning status and details of a tenant
   */
  static async getTenantStatus(tenantId: string): Promise<ITenant> {
    const tenant = await Tenant.findOne({ tenantId }).populate('adminUserId', 'name email');
    if (!tenant) {
      throw ApiError.notFound(`Tenant with ID '${tenantId}' not found.`);
    }
    return tenant;
  }

  /**
   * List all tenants (Super Admin view)
   */
  static async listTenants(options: {
    page?: number;
    limit?: number;
    search?: string;
    status?: string;
  }): Promise<{ tenants: ITenant[]; total: number; totalPages: number }> {
    const page = options.page && options.page > 0 ? options.page : 1;
    const limit = options.limit && options.limit > 0 ? options.limit : 10;
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = {};
    if (options.status && options.status.trim()) {
      const normalizedStatus = options.status.trim().toUpperCase();
      if (normalizedStatus === 'ACTIVE') {
        query.status = TenantStatus.READY;
      } else {
        query.status = normalizedStatus;
      }
    }
    if (options.search && options.search.trim()) {
      const searchRegex = { $regex: options.search.trim(), $options: 'i' };
      query.$or = [
        { organizationName: searchRegex },
        { tenantId: searchRegex },
        { adminEmail: searchRegex },
      ];
    }

    const [tenants, total] = await Promise.all([
      Tenant.find(query)
        .populate('adminUserId', 'name email role')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Tenant.countDocuments(query),
    ]);

    return {
      tenants,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Retry failed provisioning for a tenant
   */
  static async retryProvisioning(tenantId: string): Promise<ITenant> {
    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) {
      throw ApiError.notFound(`Tenant '${tenantId}' not found.`);
    }

    if (tenant.status === TenantStatus.READY) {
      throw ApiError.badRequest('Tenant is already fully provisioned.');
    }

    tenant.status = TenantStatus.PENDING;
    tenant.progress = 5;
    tenant.statusMessage = 'Provisioning retry scheduled...';
    tenant.errorMessage = undefined;
    await tenant.save();

    setImmediate(() => {
      AtlasProvisioningService.provisionTenant(tenantId).catch((err) => {
        console.error(`❌ Provisioning retry failed for ${tenantId}:`, err);
      });
    });

    return tenant;
  }

  /**
   * Delete tenant: tear down Atlas Project and Cluster
   */
  static async deleteTenant(tenantId: string): Promise<void> {
    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) {
      throw ApiError.notFound(`Tenant '${tenantId}' not found.`);
    }

    // If Atlas Project was created, delete it
    if (tenant.atlasProjectId) {
      try {
        await AtlasProvisioningService.deleteProject(tenant.atlasProjectId);
        console.log(`🗑️ Deleted Atlas Project ${tenant.atlasProjectId} for tenant ${tenantId}`);
      } catch (err: any) {
        console.warn(`Could not delete Atlas Project ${tenant.atlasProjectId}:`, err.message);
      }
    }

    tenant.isActive = false;
    await tenant.save();
  }
}

