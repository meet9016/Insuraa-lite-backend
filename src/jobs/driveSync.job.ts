/**
 * Copies new agency documents to the agency's own Google Drive (every minute when RUN_JOBS=true and
 * the compliance gate is open; also callable from tests). Nothing happens while
 * GOOGLE_DRIVE_STORAGE_MODE=off or live is still blocked (driveGate.ts).
 *
 * Only documents queued at upload time (driveSync, platform/storage/driveDocuments.ts). For each one:
 * 1. Claimed with a lease (two servers or two runs never copy the same document at once; a crashed
 *    run's document is taken again when its lease ends).
 * 2. Read from the server copy, checked against its stored SHA-256.
 * 3. A Drive file id is reserved and SAVED before the upload, so a repeated upload finds the file of
 *    the first attempt instead of making a duplicate.
 * 4. Uploaded into the customer's folder; Google's MD5 and size must match (driveClient.ts).
 * 5. Only then: location = Google Drive, driveSync removed, and the server copy deleted.
 * Until step 5 the document keeps opening from the server: an upload that fails, stops half-way or
 * is cancelled never leaves a document missing.
 *
 * Failures: network / 5xx / rate limits retry with backoff (also inside the client); storage full
 * or access revoked stop the agency's copies and tell its admins (settings page, audit) - documents
 * wait on the server, Insuraa never switches to another Google account; after MAX_ATTEMPTS a
 * document is marked failed (kept on the server) until an admin asks to try again.
 *
 * Each run also reads, every few minutes per account, the Drive change feed (driveChanges.ts):
 * documents trashed, deleted or changed in Drive are marked, and their cached copies dropped. A
 * failure there never stops the copies.
 */
import { Readable } from 'node:stream';
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { Tenant, ITenant } from '../modules/platform/tenants/tenant.model.js';
import { tenantModels } from '../core/db/tenantModels.js';
import { inAgency } from '../modules/platform/customerAccounts/agencyContext.js';
import { DriveError } from '../modules/platform/storage/googleDrive/driveErrors.js';
import { IStorageAccount } from '../modules/platform/storage/googleDrive/storageSchemas.js';
import { accountRef, driveCallsAllowed, driveProvider } from '../modules/platform/storage/driveRuntime.js';
import { SyncItem, SyncTarget, SYNC_TARGETS } from '../modules/platform/storage/driveDocuments.js';
import { changesDue, pollDriveChanges } from '../modules/platform/storage/driveChanges.js';
import { audit, markNeedsReconnect, recordAccountError, refreshQuota } from '../modules/platform/storage/storageAccount.service.js';
import { StorageAccount } from '../modules/platform/storage/storageModels.js';
import { env } from '../config/env.js';

export const MAX_ATTEMPTS = 6;
const LEASE_MS = 10 * 60_000;
const BATCH = 25;
const FULL_RETRY_MS = 60 * 60_000;
/** Free space below which documents already on the server are not moved (new uploads still are). */
const MOVE_MIN_FREE_BYTES = 100 * 1024 * 1024;

/**
 * Documents still on the server (stored before Drive was connected, or while it was disconnected
 * or full) are queued a batch at a time, only when nothing else of the agency is waiting and its
 * Drive has room: new uploads always go first, and a full Drive is never filled further.
 */
export const queueExistingDocuments = async (account: IStorageAccount, now: Date): Promise<number> => {
  if (!env.GOOGLE_DRIVE_MOVE_EXISTING) return 0;
  if (account.lastError?.code === 'DRIVE_STORAGE_FULL') return 0;
  const { limit, usage } = account.quota ?? { limit: null, usage: 0 };
  if (limit !== null && limit !== undefined && limit - usage < MOVE_MIN_FREE_BYTES) return 0;
  for (const target of SYNC_TARGETS) if ((await target.counts()).waiting > 0) return 0;
  let queued = 0;
  for (const target of SYNC_TARGETS) {
    if (queued >= BATCH) break;
    queued += await target.queueExisting(now, BATCH - queued);
  }
  return queued;
};

/** Minutes between attempts: 1, 2, 4, 8, 16, ... at most 6 hours. */
export const nextDelayMs = (attempts: number) => Math.min(6 * 3600_000, 60_000 * 2 ** Math.max(0, attempts - 1));

const toBuffer = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
};

export interface SyncReport {
  copied: number;
  retried: number;
  failed: number;
  stopped: string | null;
  /** Documents already on the server queued in this run to be moved to Drive. */
  queuedExisting?: number;
}

type Outcome = 'copied' | 'retried' | 'failed' | 'skipped' | { stop: string };

const processItem = async (target: SyncTarget, item: SyncItem, account: IStorageAccount, now: Date): Promise<Outcome> => {
  const Model = target.model();
  const lease = new Date(now.getTime() + LEASE_MS);
  const sp = target.syncPath;
  const claimed = await Model.updateOne(target.filter(item, { state: item.sync.state, attempts: item.sync.attempts, leaseUntil: item.sync.leaseUntil }), { $set: { [`${sp}.state`]: 'uploading', [`${sp}.leaseUntil`]: lease } }, { timestamps: false });
  if (claimed.modifiedCount !== 1) return 'skipped';
  const held = { state: 'uploading', leaseUntil: lease } as const;
  const release = async (set: Record<string, unknown>) => {
    await Model.updateOne(target.filter(item, held), { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`${sp}.${k}`, v])) }, { timestamps: false });
  };
  const tenantId = account.tenantId.toString();
  const ids = { tenantId, storageAccountId: account._id.toString(), documentKind: item.kind, customerId: item.customerId?.toString() ?? null, policyId: item.policyId?.toString() ?? null, documentId: Types.ObjectId.isValid(item.documentId) && item.documentId.length === 24 ? item.documentId : null };
  const fail = async (code: string, opts: { countAttempt: boolean; resetFileId?: boolean; delayMs?: number }) => {
    const attempts = item.sync.attempts + (opts.countAttempt ? 1 : 0);
    const final = opts.countAttempt && attempts >= MAX_ATTEMPTS;
    await release({ state: final ? 'failed' : 'pending', attempts, leaseUntil: null, lastError: code, nextAttemptAt: new Date(now.getTime() + (opts.delayMs ?? nextDelayMs(attempts))), ...(opts.resetFileId ? { fileId: null } : {}) });
    if (final) await audit({ action: 'document.upload_failed', ...ids, code });
    return final ? ('failed' as const) : ('retried' as const);
  };

  try {
    const stream = await target.readLocal(item);
    if (!stream) return fail('LOCAL_FILE_MISSING', { countAttempt: true, delayMs: FULL_RETRY_MS });
    const bytes = await toBuffer(stream);
    if (item.sha256 && crypto.createHash('sha256').update(bytes).digest('hex') !== item.sha256) return fail('LOCAL_CHECKSUM_MISMATCH', { countAttempt: true, delayMs: FULL_RETRY_MS });

    const provider = driveProvider();
    const ref = accountRef(account);
    let fileId = item.sync.fileId;
    if (!fileId) {
      fileId = await provider.reserveId(ref);
      const kept = await Model.updateOne(target.filter(item, held), { $set: { [`${sp}.fileId`]: fileId } }, { timestamps: false });
      if (kept.modifiedCount !== 1) return 'skipped'; // cancelled meanwhile (disconnect, deleted)
    }

    let customer: { id: string; code: string | null; name: string } | undefined;
    if (item.customerId) {
      const c = await tenantModels().Customer.findById(item.customerId).select('code name').lean();
      if (!c) return fail('CUSTOMER_MISSING', { countAttempt: true });
      customer = { id: c._id.toString(), code: c.code ?? null, name: c.name };
    }
    let policy: { id: string; number: string } | null = null;
    if (item.policyId) {
      const p = await tenantModels().Policy.findById(item.policyId).select('policyNumber').lean();
      if (p) policy = { id: p._id.toString(), number: p.policyNumber };
    }

    const loc = await provider.put({ account: ref, kind: item.kind, documentId: item.documentId, customer, policy, category: item.category, fileName: item.fileName, mimeType: item.mimeType, bytes, fileId });
    const done = await Model.updateOne(
      target.filter(item, held),
      { $set: { [target.locationPath]: { provider: 'google_drive', accountId: new Types.ObjectId(loc.accountId), fileId: loc.fileId, folderId: loc.folderId, md5: loc.md5 } }, $unset: { [sp]: 1 } },
      { timestamps: false }
    );
    if (done.modifiedCount !== 1) {
      // Cancelled or deleted while uploading: the document stays where it was; the copy goes to the Drive trash.
      await provider.remove(ref, loc).catch(() => undefined);
      return 'skipped';
    }
    await target.removeLocal(item).catch(() => undefined);
    await audit({ action: 'document.stored_in_drive', ...ids });
    return 'copied';
  } catch (error) {
    const e = error instanceof DriveError ? error : null;
    const code = e?.code ?? 'SYNC_ERROR';
    if (code === 'DRIVE_ACCESS_REVOKED' || code === 'DRIVE_ACCOUNT_NOT_CONNECTED') {
      await fail(code, { countAttempt: false, delayMs: 0 });
      await markNeedsReconnect(account);
      return { stop: code };
    }
    if (code === 'DRIVE_STORAGE_FULL') {
      await fail(code, { countAttempt: false, delayMs: FULL_RETRY_MS });
      await recordAccountError(account, code);
      await audit({ action: 'document.upload_failed', ...ids, code });
      return { stop: code };
    }
    if (code === 'DRIVE_DISABLED' || code === 'DRIVE_COMPLIANCE_PENDING' || code === 'DRIVE_MISCONFIGURED') {
      await fail(code, { countAttempt: false, delayMs: FULL_RETRY_MS });
      return { stop: code };
    }
    if (code === 'DRIVE_CHECKSUM_MISMATCH') return fail(code, { countAttempt: true, resetFileId: true });
    return fail(code, { countAttempt: true });
  }
};

/** One agency's due copies (in its context). */
export const syncTenantDocuments = async (tenant: ITenant, now = new Date()): Promise<SyncReport> => {
  const report: SyncReport = { copied: 0, retried: 0, failed: 0, stopped: null };
  if (!driveCallsAllowed()) return { ...report, stopped: 'DRIVE_DISABLED' };
  return inAgency(tenant, async () => {
    const account = await StorageAccount.findOne({ tenantId: tenant._id, active: true }).lean();
    if (!account || account.status !== 'connected') return { ...report, stopped: 'DRIVE_ACCOUNT_NOT_CONNECTED' };
    report.queuedExisting = await queueExistingDocuments(account, now);
    for (const target of SYNC_TARGETS) {
      for (const item of await target.due(now, BATCH)) {
        const outcome = await processItem(target, item, account, now);
        if (typeof outcome === 'object') {
          report.stopped = outcome.stop;
          if (outcome.stop === 'DRIVE_STORAGE_FULL') await refreshQuota(account).catch(() => undefined);
          return report;
        }
        if (outcome !== 'skipped') report[outcome]++;
      }
    }
    return report;
  });
};

/** Every agency with a connected account; quota is checked once an hour per account. */
export const runDriveSync = async (now = new Date()) => {
  if (!driveCallsAllowed()) return 0;
  const accounts = await StorageAccount.find({ status: 'connected' }).lean();
  let copied = 0;
  for (const account of accounts) {
    const tenant = (await Tenant.findById(account.tenantId).lean()) as ITenant | null;
    if (!tenant || !['READY', 'LEGACY_SHARED'].includes(tenant.infra?.status ?? '')) continue;
    try {
      copied += (await syncTenantDocuments(tenant, now)).copied;
      if (!account.quota?.checkedAt || now.getTime() - account.quota.checkedAt.getTime() > 3600_000) {
        await inAgency(tenant, () => refreshQuota(account)).catch(() => undefined);
      }
      if (changesDue(account, now)) await inAgency(tenant, () => pollDriveChanges(account, now)).catch(() => undefined);
    } catch (error) {
      console.warn(`🗂️ Drive copy skipped for ${tenant._id}: ${(error as Error).message}`);
    }
  }
  return copied;
};

export const startDriveSyncJob = (): NodeJS.Timeout => {
  let running = false;
  const run = () => {
    if (running || !driveCallsAllowed()) return;
    running = true;
    void runDriveSync()
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(run, 60_000);
  timer.unref();
  return timer;
};
