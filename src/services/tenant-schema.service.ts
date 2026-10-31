import mongoose from 'mongoose';
import { userSchema, IUser } from '../models/user.model.js';
import { customerSchema, ICustomer } from '../models/customer.model.js';

export interface TenantSeedData {
  tenantId: string;
  adminName: string;
  adminEmail: string;
  adminPasswordHash: string;
  adminPhone?: string;
}

export class TenantSchemaService {
  /**
   * Connect to the newly provisioned tenant cluster and initialize collections,
   * schemas, indexes, and initial admin user.
   */
  static async initializeTenantDatabase(
    connectionUri: string,
    seedData: TenantSeedData
  ): Promise<void> {
    console.log(`🚀 [TenantSchemaService] Initializing schemas for tenant ${seedData.tenantId}...`);

    let conn: mongoose.Connection | null = null;
    try {
      conn = await mongoose.createConnection(connectionUri, {
        serverSelectionTimeoutMS: 30000,
      }).asPromise();

      console.log(`🔌 [TenantSchemaService] Connected to tenant database: ${conn.name}`);

      // Compile models specifically on this tenant connection
      const TenantUser = conn.model<IUser>('User', userSchema);
      const TenantCustomer = conn.model<ICustomer>('Customer', customerSchema);

      // Create indexes for all models in the tenant's database
      await Promise.all([
        TenantUser.createIndexes(),
        TenantCustomer.createIndexes(),
      ]);
      console.log(`📋 [TenantSchemaService] Indexes created successfully.`);

      // Seed initial Admin user in the tenant's database
      const existingUser = await TenantUser.findOne({ email: seedData.adminEmail.toLowerCase() });
      if (!existingUser) {
        // Insert admin directly without re-hashing password
        await TenantUser.collection.insertOne({
          name: seedData.adminName,
          email: seedData.adminEmail.toLowerCase(),
          password: seedData.adminPasswordHash,
          role: 'ADMIN',
          phone: seedData.adminPhone || '',
          tenantId: seedData.tenantId,
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        console.log(`👤 [TenantSchemaService] Admin user seeded in tenant database: ${seedData.adminEmail}`);
      }

      console.log(`✅ [TenantSchemaService] Tenant database initialization complete.`);
    } catch (error) {
      console.error(`❌ [TenantSchemaService] Failed to initialize tenant database:`, error);
      throw error;
    } finally {
      if (conn) {
        await conn.close();
      }
    }
  }
}

