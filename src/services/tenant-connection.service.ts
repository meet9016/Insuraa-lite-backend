import mongoose, { Model } from 'mongoose';
import { Tenant, TenantStatus } from '../models/tenant.model.js';
import { userSchema, IUser } from '../models/user.model.js';
import { customerSchema, ICustomer } from '../models/customer.model.js';
import { decrypt } from '../utils/encryption.js';

export interface TenantModels {
  User: Model<IUser>;
  Customer: Model<ICustomer>;
}

interface CachedTenantConnection {
  connection: mongoose.Connection;
  models: TenantModels;
  lastAccessed: number;
}

export class TenantConnectionService {
  private static connections = new Map<string, CachedTenantConnection>();
  private static IDLE_TIMEOUT_MS = 1000 * 60 * 30; // 30 mins

  /**
   * Get dynamic database connection and tenant-bound models for a specific tenant
   */
  static async getTenantModels(tenantId: string): Promise<TenantModels> {
    const cached = this.connections.get(tenantId);
    if (cached && cached.connection.readyState === 1) {
      cached.lastAccessed = Date.now();
      return cached.models;
    }

    // Connect to tenant cluster
    const connection = await this.createTenantConnection(tenantId);

    // Bind existing application schemas specifically to this tenant's connection
    const models: TenantModels = {
      User: connection.model<IUser>('User', userSchema),
      Customer: connection.model<ICustomer>('Customer', customerSchema),
    };

    this.connections.set(tenantId, {
      connection,
      models,
      lastAccessed: Date.now(),
    });

    return models;
  }

  /**
   * Create new connection for a tenant
   */
  private static async createTenantConnection(tenantId: string): Promise<mongoose.Connection> {
    const tenant = await Tenant.findOne({ tenantId }).select('+connectionUriEncrypted');

    if (!tenant) {
      throw new Error(`Tenant '${tenantId}' does not exist.`);
    }

    if (tenant.status !== TenantStatus.READY) {
      throw new Error(
        `Tenant '${tenantId}' is currently in state '${tenant.status}'. Progress: ${tenant.progress}%. ${tenant.statusMessage}`
      );
    }

    if (!tenant.connectionUriEncrypted) {
      throw new Error(`Connection string for tenant '${tenantId}' is missing.`);
    }

    const uri = decrypt(tenant.connectionUriEncrypted);

    console.log(`🔌 [TenantConnectionManager] Opening connection to tenant cluster: ${tenant.tenantId}`);

    const connection = mongoose.createConnection(uri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 15000,
    });

    connection.on('error', (err) => {
      console.error(`❌ [Tenant DB Error] Tenant ${tenantId}:`, err);
    });

    connection.on('disconnected', () => {
      console.warn(`⚠️ [Tenant DB Disconnected] Tenant ${tenantId}`);
      this.connections.delete(tenantId);
    });

    // Wait until connected
    await connection.asPromise();

    return connection;
  }

  /**
   * Close a specific tenant connection (e.g. when deactivating)
   */
  static async closeTenantConnection(tenantId: string): Promise<void> {
    const cached = this.connections.get(tenantId);
    if (cached) {
      await cached.connection.close();
      this.connections.delete(tenantId);
      console.log(`🔌 [TenantConnectionManager] Closed connection for tenant ${tenantId}`);
    }
  }

  /**
   * Periodic sweep to close idle connections
   */
  static cleanupIdleConnections(): void {
    const now = Date.now();
    for (const [tenantId, cached] of this.connections.entries()) {
      if (now - cached.lastAccessed > this.IDLE_TIMEOUT_MS) {
        console.log(`🧹 [TenantConnectionManager] Closing idle connection for tenant ${tenantId}`);
        cached.connection.close().catch(() => {});
        this.connections.delete(tenantId);
      }
    }
  }
}

