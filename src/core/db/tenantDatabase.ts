/**
 * Tenant database setup and identity checks.
 *
 * - initializeTenantDatabase(): idempotent. Writes the identity marker document in the
 *   `_system.meta` collection ({ tenantId, environment, schemaVersion, initializedAt,
 *   migrations }), creates the business collections and their indexes, and the default
 *   organization settings. If a marker already exists for a DIFFERENT tenant or environment it
 *   refuses and changes nothing.
 * - verifyTenantIdentity(): the check every new tenant connection must pass before use.
 * - verifyIsolation(): proves the tenant's database user cannot write to another database.
 * - buildTenantUri(): adds the tenant user's credentials to the stored (credential-free) address,
 *   in memory only. Never log its result.
 */
import { Connection } from 'mongoose';
import { modelsFor, TENANT_MODEL_NAMES } from './tenantModels.js';

/**
 * Schema versions (`_system.meta.migrations` lists the ones applied to a database):
 *   1  collections, indexes and settings (initializeTenantDatabase)
 *   2  customer email optional: the unique email index only covers customers with an email
 *      (upgradeTenantDatabase replaces the old index once)
 */
export const TENANT_SCHEMA_VERSION = 9;
export const META_COLLECTION = '_system.meta';
const META_ID = 'tenant';

export interface TenantMeta {
  _id: string;
  tenantId: string;
  environment: string;
  schemaVersion: number;
  initializedAt: Date;
  migrations: { version: number; appliedAt: Date }[];
}

export class TenantIdentityError extends Error {
  constructor(readonly reason: 'MISSING' | 'TENANT_MISMATCH' | 'ENVIRONMENT_MISMATCH' | 'SCHEMA') {
    super(`Tenant database identity check failed (${reason}).`);
    this.name = 'TenantIdentityError';
  }
}

export const buildTenantUri = (connectionUri: string, username: string, password: string): string => {
  const match = connectionUri.match(/^(mongodb(?:\+srv)?:\/\/)(.*)$/);
  if (!match || match[2].includes('@')) throw new Error('Invalid stored connection address.');
  return `${match[1]}${encodeURIComponent(username)}:${encodeURIComponent(password)}@${match[2]}`;
};

export const verifyTenantIdentity = async (conn: Connection, expected: { tenantId: string; environment: string }): Promise<TenantMeta> => {
  const meta = (await conn.db!.collection<TenantMeta>(META_COLLECTION).findOne({ _id: META_ID })) as TenantMeta | null;
  if (!meta) throw new TenantIdentityError('MISSING');
  if (meta.tenantId !== expected.tenantId) throw new TenantIdentityError('TENANT_MISMATCH');
  if (meta.environment !== expected.environment) throw new TenantIdentityError('ENVIRONMENT_MISMATCH');
  if (!Number.isInteger(meta.schemaVersion) || meta.schemaVersion < 1) throw new TenantIdentityError('SCHEMA');
  return meta;
};

export const initializeTenantDatabase = async (
  conn: Connection,
  input: { tenantId: string; environment: string; settings?: { timezone?: string; currency?: string } }
): Promise<TenantMeta> => {
  const metaCollection = conn.db!.collection<TenantMeta>(META_COLLECTION);
  const existing = (await metaCollection.findOne({ _id: META_ID })) as TenantMeta | null;
  if (existing) {
    if (existing.tenantId !== input.tenantId) throw new TenantIdentityError('TENANT_MISMATCH');
    if (existing.environment !== input.environment) throw new TenantIdentityError('ENVIRONMENT_MISMATCH');
  }

  const models = modelsFor(conn);
  for (const name of TENANT_MODEL_NAMES) {
    const model = models[name];
    await model.createCollection().catch((e: { codeName?: string }) => {
      if (e?.codeName !== 'NamespaceExists') throw e;
    });
    await model.createIndexes();
  }

  await conn.db!.collection<{ _id: string }>('settings').updateOne(
    { _id: 'organization' },
    { $setOnInsert: { timezone: input.settings?.timezone ?? 'Asia/Kolkata', currency: input.settings?.currency ?? 'INR', claimNumberPrefix: 'CLM', createdAt: new Date() } },
    { upsert: true }
  );

  const now = new Date();
  await metaCollection.updateOne(
    { _id: META_ID },
    {
      $setOnInsert: { tenantId: input.tenantId, environment: input.environment, initializedAt: now, migrations: [] },
      $set: { schemaVersion: TENANT_SCHEMA_VERSION, updatedAt: now },
    },
    { upsert: true }
  );
  // Record the schema versions once (idempotent): a new database starts at the latest version.
  for (let version = 1; version <= TENANT_SCHEMA_VERSION; version++) {
    await metaCollection.updateOne({ _id: META_ID, 'migrations.version': { $ne: version } }, { $push: { migrations: { version, appliedAt: now } } });
  }
  return verifyTenantIdentity(conn, input);
};

/**
 * Brings an existing tenant database up to TENANT_SCHEMA_VERSION; called on every new connection,
 * after the identity check. Each step runs once (recorded in `_system.meta.migrations`) and is safe
 * to repeat or to run from two servers at the same time. A failed step is logged and retried on the
 * next connection; it never blocks the workspace.
 *   2: replace the customers' unique email index with one that ignores customers without an email.
 *   3: the customers' PAN index (finding a customer by PAN when policies are uploaded).
 *   4: the Insuraa Customer app collections (vault, document grants / requests / activity, customer
 *      requests, claim assistance, notifications) and their indexes.
 *   5: review drafts of policy readings, commission payments and allocations, and their indexes
 *      (the unique indexes are what stop duplicate financial records).
 *   6: code counters, customer notes, agency files and renewal records, and the indexes of the
 *      customer and group codes (the codes themselves: tenant/codes/codes.ts ensureCodes).
 *   7: premium receipts, and the index of follow-ups that are about a customer, not a policy.
 *   8: the Google Drive copy job's indexes (agency files, policy documents, commission payment
 *      proofs waiting for a copy); partial, so they stay empty while Drive is not used.
 */
export const upgradeTenantDatabase = async (conn: Connection, meta: TenantMeta): Promise<void> => {
  const done = new Set((meta.migrations ?? []).map((m) => m.version));
  const metaCollection = conn.db!.collection<TenantMeta>(META_COLLECTION);
  const record = (version: number) =>
    metaCollection.updateOne(
      { _id: META_ID, 'migrations.version': { $ne: version } },
      { $push: { migrations: { version, appliedAt: new Date() } }, $max: { schemaVersion: version }, $set: { updatedAt: new Date() } }
    );
  if (!done.has(2)) {
    try {
      const customers = modelsFor(conn).Customer;
      const indexes = (await customers.collection.indexes().catch(() => [])) as { name?: string; partialFilterExpression?: unknown }[];
      if (indexes.some((i) => i.name === 'tenantId_1_email_1' && !i.partialFilterExpression)) {
        await customers.collection.dropIndex('tenantId_1_email_1').catch((e: { codeName?: string }) => {
          if (e?.codeName !== 'IndexNotFound') throw e;
        });
      }
      await customers.createIndexes();
      await record(2);
    } catch (error) {
      console.error(`Tenant database upgrade to version 2 failed for tenant ${meta.tenantId}; it is retried on the next connection. ${(error as Error)?.message ?? ''}`);
    }
  }
  if (!done.has(3)) {
    try {
      await modelsFor(conn).Customer.createIndexes();
      await record(3);
    } catch (error) {
      console.error(`Tenant database upgrade to version 3 failed for tenant ${meta.tenantId}; it is retried on the next connection. ${(error as Error)?.message ?? ''}`);
    }
  }
  if (!done.has(4)) {
    try {
      const models = modelsFor(conn);
      for (const name of ['VaultDocument', 'DocumentGrant', 'DocumentRequest', 'DocumentActivity', 'CustomerRequest', 'ClaimAssistanceRequest', 'CustomerNotification'] as const) {
        await models[name].createCollection().catch((e: { codeName?: string }) => {
          if (e?.codeName !== 'NamespaceExists') throw e;
        });
        await models[name].createIndexes();
      }
      await record(4);
    } catch (error) {
      console.error(`Tenant database upgrade to version 4 failed for tenant ${meta.tenantId}; it is retried on the next connection. ${(error as Error)?.message ?? ''}`);
    }
  }
  if (!done.has(5)) {
    try {
      const models = modelsFor(conn);
      for (const name of ['ExtractionDraft', 'CommissionPayment', 'CommissionAllocation'] as const) {
        await models[name].createCollection().catch((e: { codeName?: string }) => {
          if (e?.codeName !== 'NamespaceExists') throw e;
        });
        await models[name].createIndexes();
      }
      await record(5);
    } catch (error) {
      console.error(`Tenant database upgrade to version 5 failed for tenant ${meta.tenantId}; it is retried on the next connection. ${(error as Error)?.message ?? ''}`);
    }
  }
  if (!done.has(6)) {
    try {
      const models = modelsFor(conn);
      for (const name of ['Counter', 'CustomerNote', 'CustomerFile', 'RenewalRecord'] as const) {
        await models[name].createCollection().catch((e: { codeName?: string }) => {
          if (e?.codeName !== 'NamespaceExists') throw e;
        });
        await models[name].createIndexes();
      }
      await models.Customer.createIndexes();
      await models.FamilyGroup.createIndexes();
      await record(6);
    } catch (error) {
      console.error(`Tenant database upgrade to version 6 failed for tenant ${meta.tenantId}; it is retried on the next connection. ${(error as Error)?.message ?? ''}`);
    }
  }
  if (!done.has(7)) {
    try {
      const models = modelsFor(conn);
      await models.PremiumReceipt.createCollection().catch((e: { codeName?: string }) => {
        if (e?.codeName !== 'NamespaceExists') throw e;
      });
      await models.PremiumReceipt.createIndexes();
      await models.FollowUp.createIndexes();
      await record(7);
    } catch (error) {
      console.error(`Tenant database upgrade to version 7 failed for tenant ${meta.tenantId}; it is retried on the next connection. ${(error as Error)?.message ?? ''}`);
    }
  }
  if (!done.has(8)) {
    try {
      const models = modelsFor(conn);
      await models.CustomerFile.createIndexes();
      await models.Policy.createIndexes();
      await models.CommissionPayment.createIndexes();
      await record(8);
    } catch (error) {
      console.error(`Tenant database upgrade to version 8 failed for tenant ${meta.tenantId}; it is retried on the next connection. ${(error as Error)?.message ?? ''}`);
    }
  }
  // 9: documents found by their Drive file id (Drive change feed), indexes only.
  if (!done.has(9)) {
    try {
      const models = modelsFor(conn);
      await models.CustomerFile.createIndexes();
      await models.Policy.createIndexes();
      await models.CommissionPayment.createIndexes();
      await record(9);
    } catch (error) {
      console.error(`Tenant database upgrade to version 9 failed for tenant ${meta.tenantId}; it is retried on the next connection. ${(error as Error)?.message ?? ''}`);
    }
  }
};

/**
 * True when the error is MongoDB refusing an action for lack of privileges. Self-managed and
 * dedicated clusters answer 13 Unauthorized; Atlas shared tiers (M0) answer through a proxy with
 * 8000 AtlasError "user is not allowed to do action [...]".
 */
export const isAuthorizationError = (error: unknown): boolean => {
  const e = error as { code?: number; codeName?: string; message?: string } | null;
  if (!e) return false;
  if (e.code === 13 || e.codeName === 'Unauthorized') return true;
  return (e.code === 8000 || e.codeName === 'AtlasError') && /not allowed to do action|not authorized/i.test(e.message ?? '');
};

/** True only if this connection's user is refused when writing to a different database. */
export const verifyIsolation = async (conn: Connection): Promise<boolean> => {
  const probe = conn.getClient().db(`insuraa_isolation_probe_${conn.db!.databaseName}`.slice(0, 38));
  try {
    await probe.collection('probe').insertOne({ at: new Date() });
    await probe.dropDatabase().catch(() => undefined);
    console.warn('🚨 Isolation check: the tenant database user could write to another database.');
    return false;
  } catch (error) {
    if (isAuthorizationError(error)) return true;
    const e = error as { code?: number; codeName?: string; name?: string };
    // Codes only: never the connection string or credentials.
    console.warn(`⚠️ Isolation check got an unexpected error: ${e.name ?? 'Error'} code=${e.code ?? 'n/a'} codeName=${e.codeName ?? 'n/a'}`);
    return false;
  }
};
