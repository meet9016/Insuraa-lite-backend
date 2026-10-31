/**
 * Moves one LEGACY_SHARED tenant's business data (customers, staff profiles, policies, claims)
 * from the shared platform collections into its own, already provisioned database.
 *
 * Safety rules:
 * - One tenant at a time; only tenants whose migration status is READY_TO_MIGRATE (provisioned),
 *   IN_PROGRESS or FAILED (resume). A VERIFIED/switched tenant is refused (no duplicate runs).
 * - Dry run: counts only, no writes anywhere.
 * - Copy: batches of upserts by _id (same ids, all fields, original timestamps), so an
 *   interrupted run can simply be started again.
 * - Verify per collection: counts equal, a random sample compared field by field, and every
 *   schema index present on the target.
 * - Switch (optional, default on): a final catch-up pass, a re-check of the counts, then the
 *   tenant becomes READY and its requests use the tenant database. Brief writes between the
 *   catch-up and the switch would be missed: run it in a quiet period.
 * - The shared source documents are NEVER deleted here; cleanup needs separate approval.
 * Progress and results are stored in tenant.infra.migration and audited.
 */
import { isDeepStrictEqual } from 'node:util';
import { Connection, Types } from 'mongoose';
import { describeError } from '../../../config/redact.js';
import { legacyModels, modelsFor, TENANT_MODEL_NAMES, TenantModels } from '../../../core/db/tenantModels.js';
import { openUncachedTenantConnection, tenantConnections } from '../../../core/db/tenantConnections.js';
import { AuditService } from '../audit/audit.service.js';
import { Tenant } from './tenant.model.js';

const BATCH = 500;
const SAMPLE = 20;

export interface CollectionReport {
  name: string;
  sourceCount: number;
  copiedCount: number;
  verified: boolean;
  problems: string[];
}

export interface MigrationReport {
  tenantId: string;
  dryRun: boolean;
  switched: boolean;
  status: string;
  collections: CollectionReport[];
}

class MigrationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const copyCollection = async (source: TenantModels[keyof TenantModels], target: TenantModels[keyof TenantModels], tenantId: Types.ObjectId): Promise<number> => {
  let copied = 0;
  let lastId: Types.ObjectId | null = null;
  for (;;) {
    const filter: Record<string, unknown> = { tenantId };
    if (lastId) filter._id = { $gt: lastId };
    const batch = await source.collection.find(filter).sort({ _id: 1 }).limit(BATCH).toArray();
    if (batch.length === 0) break;
    await target.collection.bulkWrite(
      batch.map((doc) => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } })),
      { ordered: false }
    );
    copied += batch.length;
    lastId = batch[batch.length - 1]._id as Types.ObjectId;
  }
  return copied;
};

const verifyCollection = async (name: string, source: TenantModels[keyof TenantModels], target: TenantModels[keyof TenantModels], tenantId: Types.ObjectId): Promise<CollectionReport> => {
  const problems: string[] = [];
  const [sourceCount, targetCount] = await Promise.all([source.collection.countDocuments({ tenantId }), target.collection.countDocuments({ tenantId })]);
  if (sourceCount !== targetCount) problems.push(`count mismatch (source ${sourceCount}, target ${targetCount})`);
  const sample = await source.collection.aggregate([{ $match: { tenantId } }, { $sample: { size: SAMPLE } }]).toArray();
  for (const doc of sample) {
    const copy = await target.collection.findOne({ _id: doc._id });
    if (!copy || !isDeepStrictEqual(copy, doc)) problems.push(`document ${String(doc._id)} differs`);
  }
  await target.createIndexes();
  const present = new Set((await target.collection.listIndexes().toArray()).map((i) => JSON.stringify(i.key)));
  for (const [keys] of target.schema.indexes()) if (!present.has(JSON.stringify(keys))) problems.push(`index ${JSON.stringify(keys)} missing`);
  return { name, sourceCount, copiedCount: targetCount, verified: problems.length === 0, problems };
};

export class TenantMigrationService {
  static async migrate(tenantIdInput: string, options: { dryRun?: boolean; switchToTenantDatabase?: boolean; actor?: string } = {}): Promise<MigrationReport> {
    if (!Types.ObjectId.isValid(tenantIdInput)) throw new MigrationError('INVALID_TENANT', 'Invalid tenant id.');
    const tenantId = new Types.ObjectId(tenantIdInput);
    const dryRun = options.dryRun ?? false;
    const doSwitch = options.switchToTenantDatabase ?? true;
    const tenant = await Tenant.findById(tenantId).lean();
    if (!tenant) throw new MigrationError('TENANT_NOT_FOUND', 'Tenant not found.');
    const migrationStatus = tenant.infra?.migration?.status ?? 'NOT_REQUIRED';
    if (tenant.infra?.status !== 'LEGACY_SHARED') throw new MigrationError('NOT_LEGACY', 'Only LEGACY_SHARED tenants are migrated.');
    if (!['READY_TO_MIGRATE', 'IN_PROGRESS', 'FAILED'].includes(migrationStatus)) {
      throw new MigrationError('NOT_READY_TO_MIGRATE', migrationStatus === 'VERIFIED' ? 'This tenant was already migrated.' : 'Provision the tenant first (its database must exist).');
    }

    const source = legacyModels();
    let conn: Connection | undefined;
    const reports: CollectionReport[] = [];
    try {
      conn = await openUncachedTenantConnection(tenantId, tenant.infra);
      const target = modelsFor(conn);

      if (dryRun) {
        for (const name of TENANT_MODEL_NAMES) {
          const [sourceCount, copiedCount] = await Promise.all([source[name].collection.countDocuments({ tenantId }), target[name].collection.countDocuments({ tenantId })]);
          reports.push({ name, sourceCount, copiedCount, verified: false, problems: [] });
        }
        return { tenantId: tenantIdInput, dryRun: true, switched: false, status: migrationStatus, collections: reports };
      }

      await Tenant.updateOne({ _id: tenantId }, { $set: { 'infra.migration.status': 'IN_PROGRESS', 'infra.migration.startedAt': new Date(), 'infra.migration.errorCode': null } });
      for (const name of TENANT_MODEL_NAMES) await copyCollection(source[name], target[name], tenantId);
      for (const name of TENANT_MODEL_NAMES) reports.push(await verifyCollection(name, source[name], target[name], tenantId));
      const allVerified = reports.every((r) => r.verified);

      let switched = false;
      if (allVerified && doSwitch) {
        // Catch-up pass for anything written meanwhile, then re-check counts before switching.
        for (const name of TENANT_MODEL_NAMES) await copyCollection(source[name], target[name], tenantId);
        for (const [i, name] of TENANT_MODEL_NAMES.entries()) reports[i] = await verifyCollection(name, source[name], target[name], tenantId);
        switched = reports.every((r) => r.verified);
      }

      const verifiedNow = reports.every((r) => r.verified);
      await Tenant.updateOne(
        { _id: tenantId },
        {
          $set: {
            'infra.migration.status': verifiedNow ? 'VERIFIED' : 'FAILED',
            'infra.migration.verifiedAt': verifiedNow ? new Date() : null,
            'infra.migration.errorCode': verifiedNow ? null : 'VERIFICATION_FAILED',
            'infra.migration.collections': reports.map(({ name, sourceCount, copiedCount, verified }) => ({ name, sourceCount, copiedCount, verified })),
            ...(switched ? { 'infra.status': 'READY', 'infra.readyAt': new Date(), 'infra.migration.switchedAt': new Date() } : {}),
          },
        }
      );
      if (switched) await tenantConnections.evict(tenantIdInput);
      await AuditService.record({
        actor: { kind: options.actor ? 'user' : 'system', id: options.actor ?? 'tenant-migration' },
        action: switched ? 'tenant.migration.switched' : verifiedNow ? 'tenant.migration.verified' : 'tenant.migration.failed',
        resourceType: 'Tenant',
        resourceId: tenantIdInput,
        metadata: { collections: reports.map(({ name, sourceCount, copiedCount, verified }) => ({ name, sourceCount, copiedCount, verified })) },
      });
      return { tenantId: tenantIdInput, dryRun: false, switched, status: verifiedNow ? 'VERIFIED' : 'FAILED', collections: reports };
    } catch (error) {
      if (!dryRun) await Tenant.updateOne({ _id: tenantId }, { $set: { 'infra.migration.status': 'FAILED', 'infra.migration.errorCode': 'MIGRATION_ERROR' } });
      console.error(`Migration of tenant ${tenantIdInput} failed: ${describeError(error)}`);
      throw error;
    } finally {
      await conn?.close().catch(() => undefined);
    }
  }
}
