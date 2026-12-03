/**
 * Tenant database connection manager.
 *
 * getTenantModels(tenant) returns the business models bound to the tenant's OWN database:
 * - Keyed only by the tenant id that tenantContext resolved from the verified token + active
 *   membership + platform registry. Callers never pass a database name or URI.
 * - The address comes from the registry (AtlasCluster.connectionUri, same environment), the user
 *   from tenant.infra.databaseUser and the password is decrypted (H3) only to open the connection.
 * - Every NEW connection must pass verifyTenantIdentity (_system.meta tenantId + environment), then
 *   upgradeTenantDatabase brings an older database up to the current schema version (once).
 *   On mismatch the connection is closed, not cached, and a security event is audited.
 * - Concurrent first requests share one opening attempt. At most MAX_CONNECTIONS are kept (least
 *   recently used closed first); idle ones close after IDLE_MS. A small per-tenant pool.
 * - Failures raise 503 WORKSPACE_UNAVAILABLE. There is never a fallback to the shared database.
 * Nothing here logs the URI or the password.
 */
import mongoose, { Connection, Types } from 'mongoose';
import { env } from '../../config/env.js';
import { describeError } from '../../config/redact.js';
import { ApiError } from '../http/apiError.js';
import { TenantModels, modelsFor } from './tenantModels.js';
import { buildTenantUri, verifyTenantIdentity, TenantIdentityError, upgradeTenantDatabase } from './tenantDatabase.js';
import { AtlasCluster } from '../../modules/platform/atlas/atlasCluster.model.js';
import * as CredentialService from '../../modules/platform/credentials/credential.service.js';
import * as AuditService from '../../modules/platform/audit/audit.service.js';

const MAX_CONNECTIONS = 50;
const IDLE_MS = 10 * 60 * 1000;

interface Entry {
  conn: Connection;
  models: TenantModels;
  lastUsed: number;
}

export interface TenantConnectionTarget {
  _id: Types.ObjectId;
  infra?: { status?: string; clusterId?: Types.ObjectId | null; databaseName?: string | null; databaseUser?: string | null; environment?: string };
}

const unavailable = () => ApiError.serviceUnavailable('Your workspace database is temporarily unavailable. Please try again shortly.', 'WORKSPACE_UNAVAILABLE');

class TenantConnectionManager {
  private readonly entries = new Map<string, Entry>();
  private readonly opening = new Map<string, Promise<Entry>>();
  private sweeper?: NodeJS.Timeout;

  async getTenantModels(tenant: TenantConnectionTarget): Promise<TenantModels> {
    const key = tenant._id.toString();
    const cached = this.entries.get(key);
    if (cached && cached.conn.readyState === 1) {
      cached.lastUsed = Date.now();
      return cached.models;
    }
    if (cached) await this.evict(key);
    let pending = this.opening.get(key);
    if (!pending) {
      pending = this.open(tenant).finally(() => this.opening.delete(key));
      this.opening.set(key, pending);
    }
    return (await pending).models;
  }

  private async open(tenant: TenantConnectionTarget): Promise<Entry> {
    const key = tenant._id.toString();
    const infra = tenant.infra;
    if (infra?.status !== 'READY' || !infra.clusterId || !infra.databaseName || !infra.databaseUser || infra.environment !== env.APP_ENV) {
      console.error(
        `❌ Tenant database config unavailable for tenant ${key}: status=${infra?.status ?? 'missing'} env=${infra?.environment ?? 'missing'} (expected ${env.APP_ENV}) hasClusterId=${!!infra?.clusterId} hasDbName=${!!infra?.databaseName} hasDbUser=${!!infra?.databaseUser}`
      );
      throw unavailable();
    }

    const cluster = await AtlasCluster.findOne({ _id: infra.clusterId, tenantId: tenant._id, environment: env.APP_ENV }).select('connectionUri').lean();
    if (!cluster?.connectionUri) {
      console.error(`❌ Tenant database cluster unavailable for tenant ${key}: clusterId=${infra.clusterId.toString()} env=${env.APP_ENV} found=${!!cluster}`);
      throw unavailable();
    }
    let password: string | null = null;
    try {
      password = await CredentialService.reveal({ ownerId: key, purpose: 'tenant-db-password' });
    } catch (error) {
      console.error(`❌ Tenant database credential decryption failed for tenant ${key}: ${describeError(error)}`);
      throw unavailable();
    }
    if (!password) {
      console.error(`❌ Tenant database credential missing for tenant ${key} (purpose=tenant-db-password).`);
      throw unavailable();
    }

    let conn: Connection | undefined;
    try {
      conn = await mongoose
        .createConnection(buildTenantUri(cluster.connectionUri, infra.databaseUser, password), {
          dbName: infra.databaseName,
          authSource: 'admin',
          maxPoolSize: 5,
          minPoolSize: 0,
          serverSelectionTimeoutMS: 5000,
          connectTimeoutMS: 5000,
          socketTimeoutMS: 30000,
        })
        .asPromise();
      const meta = await verifyTenantIdentity(conn, { tenantId: key, environment: env.APP_ENV });
      await upgradeTenantDatabase(conn, meta);
    } catch (error) {
      await conn?.close().catch(() => undefined);
      if (error instanceof TenantIdentityError) {
        await AuditService.record({
          actor: { kind: 'system', id: 'tenant-connections' },
          action: 'security.tenant_identity_mismatch',
          resourceType: 'Tenant',
          resourceId: key,
          metadata: { reason: error.reason },
        }).catch(() => undefined);
        console.error(`🚨 Tenant database identity check failed for tenant ${key} (${error.reason}); connection refused.`);
      } else {
        console.error(`❌ Tenant database connection failed for tenant ${key}: ${describeError(error)}`);
      }
      throw unavailable();
    }

    conn.on('error', (err) => console.error(`Tenant database error (${key}): ${describeError(err)}`));
    const entry: Entry = { conn, models: modelsFor(conn), lastUsed: Date.now() };
    this.entries.set(key, entry);
    await this.enforceLimit();
    this.startSweeper();
    return entry;
  }

  private async enforceLimit() {
    while (this.entries.size > MAX_CONNECTIONS) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      await this.evict(oldest[0]);
    }
  }

  private startSweeper() {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep(), 60_000);
    this.sweeper.unref();
  }

  async sweep(now = Date.now()) {
    for (const [key, entry] of this.entries) if (now - entry.lastUsed > IDLE_MS) await this.evict(key);
  }

  /** Closes and forgets a tenant's connection (idle, suspended, credentials rotated). */
  async evict(tenantId: string) {
    const entry = this.entries.get(tenantId);
    this.entries.delete(tenantId);
    await entry?.conn.close().catch(() => undefined);
  }

  async closeAll() {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    await Promise.all([...this.entries.keys()].map((k) => this.evict(k)));
  }

  get size() {
    return this.entries.size;
  }
}

export const tenantConnections = new TenantConnectionManager();

/**
 * Opens a separate, uncached connection to a tenant's database using its registry address and
 * stored credential, and checks its identity marker. For the data migration (the tenant isn't
 * READY yet, so the cached manager refuses it). The caller must close it.
 */
export const openUncachedTenantConnection = async (tenantId: Types.ObjectId, infra: { clusterId?: Types.ObjectId | null; databaseName?: string | null; databaseUser?: string | null }): Promise<Connection> => {
  const key = tenantId.toString();
  if (!infra.clusterId || !infra.databaseName || !infra.databaseUser) throw new Error('Tenant database is not provisioned.');
  const cluster = await AtlasCluster.findOne({ _id: infra.clusterId, tenantId, environment: env.APP_ENV }).select('connectionUri').lean();
  const password = await CredentialService.reveal({ ownerId: key, purpose: 'tenant-db-password' });
  if (!cluster?.connectionUri || !password) throw new Error('Tenant database is not provisioned.');
  const conn = await mongoose
    .createConnection(buildTenantUri(cluster.connectionUri, infra.databaseUser, password), { dbName: infra.databaseName, authSource: 'admin', maxPoolSize: 3, serverSelectionTimeoutMS: 8000 })
    .asPromise();
  try {
    await verifyTenantIdentity(conn, { tenantId: key, environment: env.APP_ENV });
  } catch (error) {
    await conn.close().catch(() => undefined);
    throw error;
  }
  return conn;
};
