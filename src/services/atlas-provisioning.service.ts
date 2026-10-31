import urllib from 'urllib';
import { env } from '../config/env.js';
import { Tenant, TenantStatus } from '../models/tenant.model.js';
import { User } from '../models/user.model.js';
import {
  encrypt,
  decrypt,
  generateSecureDbPassword,
} from '../utils/encryption.js';
import { TenantSchemaService } from './tenant-schema.service.js';

const ATLAS_BASE_URL = 'https://cloud.mongodb.com/api/atlas/v1.0';

export class AtlasProvisioningService {
  /**
   * Helper to make authenticated requests to MongoDB Atlas Admin API
   */
  private static async request<T = unknown>(
    endpoint: string,
    options: {
      method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      data?: Record<string, unknown> | Array<unknown>;
      timeout?: number;
    } = {}
  ): Promise<{ status: number; data: T }> {
    const url = `${ATLAS_BASE_URL}${endpoint}`;
    const digestAuth = `${env.ATLAS_PUBLIC_KEY}:${env.ATLAS_PRIVATE_KEY}`;

    try {
      const response = await urllib.request(url, {
        method: options.method || 'GET',
        digestAuth,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        data: options.data,
        dataType: 'json',
        timeout: options.timeout || 30000,
      });

      if (response.status >= 400) {
        const errorData = response.data as {
          detail?: string;
          reason?: string;
          error?: number;
        };
        const errorMessage =
          errorData?.detail ||
          errorData?.reason ||
          `Atlas API error with status ${response.status}`;
        throw new Error(errorMessage);
      }

      return {
        status: response.status,
        data: response.data as T,
      };
    } catch (error: any) {
      console.error(`❌ [Atlas API Error] ${options.method || 'GET'} ${endpoint}:`, error.message);
      throw error;
    }
  }

  /**
   * 1. Create a new Atlas Project (Group)
   */
  static async createProject(projectName: string): Promise<string> {
    console.log(`📦 [Atlas] Creating new Project: ${projectName}...`);
    const res = await this.request<{ id: string }>('/groups', {
      method: 'POST',
      data: {
        name: projectName,
        orgId: env.ATLAS_ORG_ID,
      },
    });

    return res.data.id;
  }

  /**
   * 2. Configure Network Access (IP Access List) for the Project
   */
  static async configureNetworkAccess(
    projectId: string,
    cidrBlock = '0.0.0.0/0',
    comment = 'Tenant cluster access'
  ): Promise<void> {
    console.log(`🌐 [Atlas] Configuring IP Access List for Project ${projectId}...`);
    await this.request(`/groups/${projectId}/accessList`, {
      method: 'POST',
      data: [
        {
          cidrBlock,
          comment,
        },
      ],
    });
  }

  /**
   * 3. Create a Database User with readWriteAnyDatabase permission
   */
  static async createDatabaseUser(
    projectId: string,
    username: string,
    password: string
  ): Promise<void> {
    console.log(`👤 [Atlas] Creating DB User ${username} in Project ${projectId}...`);
    await this.request(`/groups/${projectId}/databaseUsers`, {
      method: 'POST',
      data: {
        databaseName: 'admin',
        username,
        password,
        roles: [
          {
            databaseName: 'admin',
            roleName: 'readWriteAnyDatabase',
          },
        ],
        scopes: [],
      },
    });
  }

  /**
   * 4. Create a new Cluster inside the Project
   */
  static async createCluster(
    projectId: string,
    clusterName: string,
    options?: {
      provider?: string;
      region?: string;
      tier?: string;
    }
  ): Promise<void> {
    const provider = options?.provider || env.ATLAS_BACKING_PROVIDER;
    const region = options?.region || env.ATLAS_REGION;
    const tier = options?.tier || env.ATLAS_INSTANCE_SIZE;

    console.log(`⚡ [Atlas] Creating Cluster ${clusterName} (${tier} in ${region} on ${provider})...`);

    await this.request(`/groups/${projectId}/clusters`, {
      method: 'POST',
      data: {
        name: clusterName,
        providerSettings: {
          providerName: 'TENANT',
          backingProviderName: provider,
          instanceSizeName: tier,
          regionName: region,
        },
      },
    });
  }

  /**
   * 5. Get Cluster Details
   */
  static async getCluster(
    projectId: string,
    clusterName: string
  ): Promise<{
    stateName: string;
    mongoDBVersion?: string;
    srvAddress?: string;
    connectionStrings?: {
      standardSrv?: string;
      standard?: string;
    };
  }> {
    const res = await this.request<any>(
      `/groups/${projectId}/clusters/${clusterName}`
    );
    return res.data;
  }

  /**
   * 6. Wait for Cluster to be ready (Polling until stateName === 'IDLE')
   */
  static async waitForClusterReady(
    projectId: string,
    clusterName: string,
    onProgress?: (elapsedSec: number, stateName: string) => Promise<void>,
    timeoutMs = 900000, // 15 mins max
    pollIntervalMs = 20000 // 20 seconds
  ): Promise<{
    srvAddress: string;
    mongoVersion?: string;
  }> {
    console.log(`⏳ [Atlas] Waiting for cluster ${clusterName} to become IDLE...`);
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      try {
        const cluster = await this.getCluster(projectId, clusterName);
        const state = cluster.stateName;
        const elapsedSec = Math.floor((Date.now() - startTime) / 1000);

        console.log(`🔄 [Atlas] Cluster ${clusterName} status: ${state} (${elapsedSec}s elapsed)`);

        if (onProgress) {
          await onProgress(elapsedSec, state);
        }

        if (state === 'IDLE') {
          const srvAddress =
            cluster.connectionStrings?.standardSrv ||
            (cluster.srvAddress ? `mongodb+srv://${cluster.srvAddress}` : '');

          if (!srvAddress) {
            throw new Error('Cluster is IDLE but SRV address is not available.');
          }

          return {
            srvAddress,
            mongoVersion: cluster.mongoDBVersion,
          };
        }

        if (state === 'FAILED' || state === 'DELETED') {
          throw new Error(`Cluster entered unexpected state: ${state}`);
        }
      } catch (err: any) {
        console.warn(`⚠️ [Atlas Poll warning]: ${err.message}`);
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    throw new Error(`Cluster provisioning timed out after ${timeoutMs / 1000}s`);
  }

  /**
   * Delete an Atlas Cluster
   */
  static async deleteCluster(projectId: string, clusterName: string): Promise<void> {
    console.log(`🗑️ [Atlas] Deleting Cluster ${clusterName} in Project ${projectId}...`);
    await this.request(`/groups/${projectId}/clusters/${clusterName}`, {
      method: 'DELETE',
    });
  }

  /**
   * Delete an Atlas Project (Group)
   */
  static async deleteProject(projectId: string): Promise<void> {
    console.log(`🗑️ [Atlas] Deleting Project ${projectId}...`);
    await this.request(`/groups/${projectId}`, {
      method: 'DELETE',
    });
  }

  /**
   * Main Provisioning Pipeline Orchestrator:
   * Dynamically sets up Project, Network Access, DB User, Cluster, and Schemas.
   */
  static async provisionTenant(tenantId: string): Promise<void> {
    console.log(`\n======================================================`);
    console.log(`🚀 [Provisioning Pipeline] Starting for Tenant: ${tenantId}`);
    console.log(`======================================================\n`);

    const tenant = await Tenant.findOne({ tenantId });
    if (!tenant) {
      console.error(`❌ Tenant ${tenantId} not found in Master Database.`);
      return;
    }

    const adminUser = await User.findById(tenant.adminUserId).select('+password');
    if (!adminUser) {
      console.error(`❌ Admin user for tenant ${tenantId} not found.`);
      return;
    }

    try {
      // 1. Create Atlas Project
      tenant.status = TenantStatus.CREATING_PROJECT;
      tenant.progress = 15;
      tenant.statusMessage = 'Creating dedicated MongoDB Atlas Project...';
      await tenant.save();

      const sanitizedOrgName = tenant.organizationName
        .replace(/[^a-zA-Z0-9-]/g, '')
        .substring(0, 20);
      const projectName = `Tenant-${sanitizedOrgName}-${tenantId.substring(0, 8)}`;
      const atlasProjectId = await this.createProject(projectName);

      tenant.atlasProjectId = atlasProjectId;
      await tenant.save();
      console.log(`✅ Project created with ID: ${atlasProjectId}`);

      // 2. Configure Network Access (Allow connection from backend & app)
      tenant.status = TenantStatus.CONFIGURING_NETWORK;
      tenant.progress = 25;
      tenant.statusMessage = 'Configuring network access list (IP whitelist)...';
      await tenant.save();

      await this.configureNetworkAccess(atlasProjectId, '0.0.0.0/0', `Access for tenant ${tenantId}`);
      console.log(`✅ Network access configured.`);

      // 3. Create Database User
      tenant.status = TenantStatus.CREATING_DB_USER;
      tenant.progress = 35;
      tenant.statusMessage = 'Creating secure database user...';
      await tenant.save();

      const dbUsername = `user_${tenantId.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
      const dbPassword = generateSecureDbPassword();
      await this.createDatabaseUser(atlasProjectId, dbUsername, dbPassword);

      tenant.dbUsername = dbUsername;
      tenant.dbPasswordEncrypted = encrypt(dbPassword);
      await tenant.save();
      console.log(`✅ DB User ${dbUsername} created.`);

      // 4. Create Dedicated Cluster
      tenant.status = TenantStatus.CREATING_CLUSTER;
      tenant.progress = 50;
      tenant.statusMessage = 'Provisioning dedicated MongoDB Cluster in cloud...';
      await tenant.save();

      // Cluster name: letters, numbers, hyphens only
      const clusterName = `Cluster-${tenantId.replace(/[^a-zA-Z0-9]/g, '')}`.substring(0, 24);
      await this.createCluster(atlasProjectId, clusterName);

      tenant.atlasClusterName = clusterName;
      await tenant.save();
      console.log(`✅ Cluster ${clusterName} creation initiated.`);

      // 5. Wait for Cluster to be ready (Poll status)
      tenant.status = TenantStatus.WAITING_FOR_CLUSTER;
      tenant.statusMessage = 'Cluster spin-up in progress on AWS (takes ~3-5 mins)...';
      await tenant.save();

      const { srvAddress, mongoVersion } = await this.waitForClusterReady(
        atlasProjectId,
        clusterName,
        async (elapsedSec) => {
          // Gradually scale progress from 50% to 85% based on elapsed time (up to 300s)
          const scaledProgress = Math.min(85, 50 + Math.floor((elapsedSec / 300) * 35));
          await Tenant.updateOne(
            { tenantId },
            {
              $set: {
                progress: scaledProgress,
                statusMessage: `Cluster spin-up in progress on AWS (${elapsedSec}s elapsed)...`,
              },
            }
          );
        }
      );

      // 6. Build and Encrypt Connection String
      // srvAddress is like "mongodb+srv://clustername.xxxx.mongodb.net"
      const hostPart = srvAddress.replace(/^mongodb\+srv:\/\//, '');
      const databaseName = `insuraa_tenant_${tenantId.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
      const fullConnectionUri = `mongodb+srv://${dbUsername}:${encodeURIComponent(
        dbPassword
      )}@${hostPart}/${databaseName}?retryWrites=true&w=majority`;

      tenant.connectionUriEncrypted = encrypt(fullConnectionUri);
      tenant.databaseName = databaseName;
      tenant.clusterInfo = {
        provider: env.ATLAS_BACKING_PROVIDER,
        region: env.ATLAS_REGION,
        tier: env.ATLAS_INSTANCE_SIZE,
        mongoVersion,
        srvAddress,
      };
      await tenant.save();
      console.log(`✅ Generated Connection URI for tenant: ${databaseName}`);

      // 7. Initialize Tenant Database Schemas & Seed Admin User
      tenant.status = TenantStatus.INITIALIZING_MODELS;
      tenant.progress = 90;
      tenant.statusMessage = 'Initializing database collections, schemas, and indexes...';
      await tenant.save();

      await TenantSchemaService.initializeTenantDatabase(fullConnectionUri, {
        tenantId,
        adminName: adminUser.name,
        adminEmail: adminUser.email,
        adminPasswordHash: adminUser.password || '',
        adminPhone: adminUser.phone,
      });

      // 8. Provisioning Complete!
      tenant.status = TenantStatus.READY;
      tenant.progress = 100;
      tenant.statusMessage = 'Tenant database and dedicated cluster are fully provisioned and ready!';
      tenant.errorMessage = undefined;
      await tenant.save();

      console.log(`\n🎉 [Provisioning Success] Tenant ${tenantId} is READY! 🎉\n`);
    } catch (error: any) {
      console.error(`💥 [Provisioning Failed] Tenant ${tenantId}:`, error);
      tenant.status = TenantStatus.FAILED;
      tenant.errorMessage = error.message || 'Unknown error occurred during provisioning';
      tenant.statusMessage = `Provisioning failed: ${tenant.errorMessage}`;
      await tenant.save();
    }
  }

  /**
   * Helper to retrieve decrypted connection URI for a tenant
   */
  static async getTenantConnectionUri(tenantId: string): Promise<string> {
    const tenant = await Tenant.findOne({ tenantId }).select('+connectionUriEncrypted');
    if (!tenant || !tenant.connectionUriEncrypted) {
      throw new Error(`Connection URI for tenant ${tenantId} not found.`);
    }
    return decrypt(tenant.connectionUriEncrypted);
  }
}

