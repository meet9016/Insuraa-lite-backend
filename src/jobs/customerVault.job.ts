/**
 * Customer document vault housekeeping (every hour when RUN_JOBS=true; also callable from tests):
 * - temp uploads older than 1 hour are removed (aborted uploads);
 * - documents deleted more than VAULT_DELETE_RETENTION_DAYS ago lose their files (metadata stays,
 *   versions marked removedAt), in every agency whose workspace is usable.
 * Authorization never depends on this job: deleted documents and expired grants are refused at once.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Tenant, ITenant } from '../modules/platform/tenants/tenant.model.js';
import { tenantModels } from '../core/db/tenantModels.js';
import { inAgency } from '../modules/platform/customerAccounts/agencyContext.js';
import { getVaultStore, vaultTempDir } from '../modules/tenant/vault/vault.storage.js';
import { removeStored } from '../modules/platform/storage/documentStorage.js';

export const sweepTempUploads = async (maxAgeMs = 3600_000) => {
  const dir = await vaultTempDir();
  let removed = 0;
  for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
    const file = path.join(dir, name);
    const st = await fsp.stat(file).catch(() => null);
    if (st && Date.now() - st.mtimeMs > maxAgeMs) {
      await fsp.rm(file, { force: true });
      removed++;
    }
  }
  return removed;
};

export const purgeDeletedDocuments = async () => {
  let purged = 0;
  const tenants = (await Tenant.find({ 'infra.status': { $in: ['READY', 'LEGACY_SHARED'] } }).lean()) as ITenant[];
  for (const tenant of tenants) {
    await inAgency(tenant, async () => {
      const { VaultDocument, CustomerFile } = tenantModels();
      const due = await VaultDocument.find({ status: 'deleted', purgeAfter: { $lte: new Date() }, 'versions.removedAt': null }).limit(500);
      for (const doc of due) {
        for (const v of doc.versions) {
          if (v.removedAt) continue;
          await getVaultStore().remove(v.storageKey).catch(() => undefined);
          v.removedAt = new Date();
        }
        await doc.save();
        purged++;
      }
      // The agency's own deleted files (customerFiles), after the same retention. A file in the
      // agency's Google Drive goes to its Drive trash (left in place while the account is not connected).
      const files = await CustomerFile.find({ deletedAt: { $ne: null }, purgedAt: null, purgeAfter: { $lte: new Date() } }).select('storageKey location').limit(500).lean();
      for (const f of files) {
        const removed = await removeStored(f, () => getVaultStore().remove(f.storageKey)).catch(() => false);
        if (!removed) continue;
        await CustomerFile.updateOne({ _id: f._id }, { $set: { purgedAt: new Date() } });
        purged++;
      }
    }).catch((e) => console.warn(`🗂️ Vault purge skipped for ${tenant._id}: ${(e as Error).message}`));
  }
  return purged;
};

export const startCustomerVaultJob = (): NodeJS.Timeout => {
  const run = () => {
    void sweepTempUploads().catch(() => undefined);
    void purgeDeletedDocuments().catch(() => undefined);
  };
  run();
  const timer = setInterval(run, 3600_000);
  timer.unref();
  return timer;
};
