/**
 * The documents that may be copied to an agency's Google Drive, one "target" per kind
 * (storageLocation.ts DOCUMENT_CLASSES minus the customer's own vault, which never goes to Drive):
 *
 *   agency_customer_file   customerfiles               driveSync / location on the record
 *   policy_document        policies.documents[]        documents.$.driveSync / documents.$.location
 *   commission_attachment  commissionpayments.attachment  attachment.driveSync / attachment.location
 *
 * Google Drive is the agency's primary store once connected; the server is the fallback.
 * A new upload is first saved on the server; queueForDrive() adds a `driveSync` (pending) when the
 * agency has a connected Google account and the compliance gate is open. The background job
 * (jobs/driveSync.job.ts) copies it, verifies it and only then sets `location` and removes the
 * server copy. Documents still on the server (stored before Drive was connected, or while it was
 * disconnected or full) are moved the same way later, a batch at a time (queueExisting), when the
 * agency has nothing else waiting and has free space: this frees the server. The customer's own
 * vault (Insuraa Customer app) is never a target and always stays on the server.
 * Every query here runs in one tenant's context (tenant-scoped models).
 */
import { Readable } from 'node:stream';
import { Model, Types } from 'mongoose';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { ExtractionJob } from '../extractions/extractionJob.model.js';
import { getDocumentStore } from '../../tenant/policies/policyDocuments.js';
import { getVaultStore } from '../../tenant/vault/vault.storage.js';
import { DocumentClass, isDriveEligible } from './storageLocation.js';
import { DriveSync } from './googleDrive/storageSchemas.js';
import { driveCallsAllowed } from './driveRuntime.js';
import { StorageAccount } from './storageModels.js';

export interface SyncItem {
  kind: DocumentClass;
  recordId: Types.ObjectId;
  /** The Insuraa document id (customer file _id, or the document-store id of a policy PDF / attachment). */
  documentId: string;
  sync: DriveSync;
  sha256: string | null;
  fileName: string;
  mimeType: 'application/pdf' | 'image/jpeg' | 'image/png';
  category: string;
  customerId: Types.ObjectId | null;
  policyId: Types.ObjectId | null;
  storageKey: string | null;
}

/** Fields of a sync record to compare or set, relative to the driveSync sub-document. */
type SyncFields = Partial<Record<keyof DriveSync, unknown>>;

export interface SyncTarget {
  kind: DocumentClass;
  model: () => Model<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Path of driveSync / location in an update of the item found by filter(). */
  syncPath: string;
  locationPath: string;
  filter(item: Pick<SyncItem, 'recordId' | 'documentId'>, sync?: SyncFields): Record<string, unknown>;
  due(now: Date, limit: number): Promise<SyncItem[]>;
  readLocal(item: SyncItem): Promise<Readable | null>;
  removeLocal(item: SyncItem): Promise<void>;
  counts(): Promise<{ inDrive: number; waiting: number; failed: number }>;
  cancelAll(): Promise<void>;
  retryFailed(now: Date): Promise<number>;
  /** Queues up to `limit` documents still on the server (no location in Drive, no copy queued). */
  queueExisting(now: Date, limit: number): Promise<number>;
  /** Documents still only on the server (not in Drive, not queued). */
  onServer(): Promise<number>;
  /** Copies waiting because the Drive was full are made due now (space is available again). */
  resumeAfterFull(now: Date): Promise<number>;
  /**
   * Drive change feed (driveChanges.ts): marks the documents stored as this Drive file as missing
   * (trashed / deleted / changed: every one whose stored MD5 differs from `md5`), or clears the mark of
   * those whose stored MD5 equals `md5` (back, unchanged). Returns how many records changed.
   */
  markMissing(fileId: string, change: { gone: 'trashed' | 'deleted' } | { md5: string }, now: Date): Promise<{ marked: number; restored: number }>;
  /** Documents in Drive currently marked missing there. */
  missing(): Promise<number>;
}

/**
 * The updates of markMissing for one location path ('location', 'documents.$[d].location', ...):
 * `at` is where the location is in the filter (for arrays: the element), `set` where it is updated.
 */
const missingUpdates = (filterPath: string, fileId: string, change: { gone: 'trashed' | 'deleted' } | { md5: string }) => {
  const base = { [`${filterPath}.provider`]: 'google_drive', [`${filterPath}.fileId`]: fileId };
  if ('gone' in change) return { mark: { ...base, [`${filterPath}.missingReason`]: { $ne: change.gone } }, reason: change.gone, restore: null };
  return {
    mark: { ...base, [`${filterPath}.md5`]: { $ne: change.md5 }, [`${filterPath}.missingReason`]: { $ne: 'changed' } },
    reason: 'changed' as const,
    restore: { ...base, [`${filterPath}.md5`]: change.md5, [`${filterPath}.missingSince`]: { $exists: true } },
  };
};
const markSet = (setPath: string, reason: string, now: Date) => ({ $set: { [`${setPath}.missingSince`]: now, [`${setPath}.missingReason`]: reason } });
const markUnset = (setPath: string) => ({ $unset: { [`${setPath}.missingSince`]: 1, [`${setPath}.missingReason`]: 1 } });

/** markMissing for a record with one location (customer files, commission attachments). */
const markSingle = async (model: Model<any>, path: string, fileId: string, change: { gone: 'trashed' | 'deleted' } | { md5: string }, now: Date) => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const u = missingUpdates(path, fileId, change);
  const marked = (await model.updateMany(u.mark, markSet(path, u.reason, now), { timestamps: false })).modifiedCount;
  const restored = u.restore ? (await model.updateMany(u.restore, markUnset(path), { timestamps: false })).modifiedCount : 0;
  return { marked, restored };
};

const prefix = (path: string, fields: SyncFields = {}) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [`${path}.${k}`, v]));
const dueOr = (path: string, now: Date) => [
  { [`${path}.state`]: 'pending', [`${path}.nextAttemptAt`]: { $lte: now } },
  { [`${path}.state`]: 'uploading', [`${path}.leaseUntil`]: { $lte: now } },
];
const isDue = (s: DriveSync | null | undefined, now: Date): s is DriveSync =>
  !!s && ((s.state === 'pending' && s.nextAttemptAt <= now) || (s.state === 'uploading' && !!s.leaseUntil && s.leaseUntil <= now));
const MIME = new Set(['application/pdf', 'image/jpeg', 'image/png']);
/** A driveSync for a document to copy now. */
export const pendingSync = (now: Date): DriveSync => ({ state: 'pending', attempts: 0, nextAttemptAt: now, leaseUntil: null, fileId: null, lastError: null, queuedAt: now });
/** A stored file (relative to its sub-document path) that is only on the server and not queued. */
const onlyOnServer = (path: string) => ({ [`${path}driveSync.state`]: { $exists: false }, [`${path}location.provider`]: { $ne: 'google_drive' } });
const FILE_ON_SERVER: Record<string, unknown> = { deletedAt: null, purgedAt: null, mimeType: { $in: [...MIME] }, ...onlyOnServer('') };
const ATTACHMENT_ON_SERVER: Record<string, unknown> = { 'attachment.documentId': { $type: 'string' }, ...onlyOnServer('attachment.') };
const tenantIdString = () => {
  const id = getTenantId();
  if (!id) throw new Error('No organization in context.');
  return id.toString();
};

const customerFiles: SyncTarget = {
  kind: 'agency_customer_file',
  model: () => tenantModels().CustomerFile,
  syncPath: 'driveSync',
  locationPath: 'location',
  filter: (item, sync) => ({ _id: item.recordId, deletedAt: null, ...prefix('driveSync', sync) }),
  async due(now, limit) {
    const rows = await tenantModels().CustomerFile.find({ deletedAt: null, $or: dueOr('driveSync', now) }).limit(limit).lean();
    return rows
      .filter((r) => isDue(r.driveSync, now) && MIME.has(r.mimeType))
      .map((r) => ({
        kind: 'agency_customer_file' as const,
        recordId: r._id,
        documentId: r._id.toString(),
        sync: r.driveSync as DriveSync,
        sha256: r.sha256,
        fileName: /\.(pdf|jpe?g|png)$/i.test(r.name) ? r.name : `${r.name}${r.mimeType === 'application/pdf' ? '.pdf' : r.mimeType === 'image/png' ? '.png' : '.jpg'}`,
        mimeType: r.mimeType as SyncItem['mimeType'],
        category: r.category,
        customerId: r.customerId,
        policyId: r.policyId ?? null,
        storageKey: r.storageKey,
      }));
  },
  readLocal: (item) => getVaultStore().open(item.storageKey!),
  removeLocal: (item) => getVaultStore().remove(item.storageKey!),
  async counts() {
    const { CustomerFile } = tenantModels();
    const [inDrive, waiting, failed] = await Promise.all([
      CustomerFile.countDocuments({ deletedAt: null, 'location.provider': 'google_drive' }),
      CustomerFile.countDocuments({ deletedAt: null, 'driveSync.state': { $in: ['pending', 'uploading'] } }),
      CustomerFile.countDocuments({ deletedAt: null, 'driveSync.state': 'failed' }),
    ]);
    return { inDrive, waiting, failed };
  },
  async cancelAll() {
    await tenantModels().CustomerFile.updateMany({ 'driveSync.state': { $exists: true } }, { $unset: { driveSync: 1 } }, { timestamps: false });
  },
  async retryFailed(now) {
    const r = await tenantModels().CustomerFile.updateMany({ deletedAt: null, 'driveSync.state': 'failed' }, { $set: { 'driveSync.state': 'pending', 'driveSync.attempts': 0, 'driveSync.nextAttemptAt': now } }, { timestamps: false });
    return r.modifiedCount;
  },
  async queueExisting(now, limit) {
    const { CustomerFile } = tenantModels();
    const ids = (await CustomerFile.find(FILE_ON_SERVER).select('_id').sort({ createdAt: 1 }).limit(limit).lean()).map((r) => r._id);
    if (!ids.length) return 0;
    return (await CustomerFile.updateMany({ _id: { $in: ids }, ...FILE_ON_SERVER }, { $set: { driveSync: pendingSync(now) } }, { timestamps: false })).modifiedCount;
  },
  onServer: () => tenantModels().CustomerFile.countDocuments(FILE_ON_SERVER),
  async resumeAfterFull(now) {
    const r = await tenantModels().CustomerFile.updateMany({ deletedAt: null, 'driveSync.state': 'pending', 'driveSync.lastError': 'DRIVE_STORAGE_FULL' }, { $set: { 'driveSync.nextAttemptAt': now } }, { timestamps: false });
    return r.modifiedCount;
  },
  markMissing: (fileId, change, now) => markSingle(tenantModels().CustomerFile, 'location', fileId, change, now),
  missing: () => tenantModels().CustomerFile.countDocuments({ deletedAt: null, 'location.provider': 'google_drive', 'location.missingSince': { $exists: true } }),
};

const policyDocuments: SyncTarget = {
  kind: 'policy_document',
  model: () => tenantModels().Policy,
  syncPath: 'documents.$.driveSync',
  locationPath: 'documents.$.location',
  filter: (item, sync) => ({ _id: item.recordId, documents: { $elemMatch: { documentId: item.documentId, ...prefix('driveSync', sync) } } }),
  async due(now, limit) {
    const rows = await tenantModels().Policy.find({ documents: { $elemMatch: { $or: dueOr('driveSync', now) } } }).select('customerId documents').limit(limit).lean();
    return rows.flatMap((p) =>
      (p.documents ?? [])
        .filter((d) => isDue(d.driveSync, now))
        .map((d) => ({
          kind: 'policy_document' as const,
          recordId: p._id,
          documentId: d.documentId,
          sync: d.driveSync as DriveSync,
          sha256: d.sha256,
          fileName: /\.pdf$/i.test(d.fileName) ? d.fileName : `${d.fileName}.pdf`,
          mimeType: 'application/pdf' as const,
          category: 'Policy Document',
          customerId: p.customerId,
          policyId: p._id,
          storageKey: null,
        }))
    );
  },
  readLocal: (item) => getDocumentStore().open(tenantIdString(), item.documentId),
  async removeLocal(item) {
    // The PDF of an AI reading is the same stored file: the reading's history still shows it, so it stays.
    const tenantId = tenantIdString();
    if (await ExtractionJob.exists({ tenantId: new Types.ObjectId(tenantId), 'storage.reviewDocumentId': item.documentId })) return;
    await getDocumentStore().remove(tenantId, item.documentId);
  },
  async counts() {
    const [row] = await tenantModels().Policy.aggregate<{ inDrive: number; waiting: number; failed: number }>([
      { $match: { tenantId: getTenantId(), 'documents.0': { $exists: true } } },
      { $unwind: '$documents' },
      {
        $group: {
          _id: null,
          inDrive: { $sum: { $cond: [{ $eq: ['$documents.location.provider', 'google_drive'] }, 1, 0] } },
          waiting: { $sum: { $cond: [{ $in: ['$documents.driveSync.state', ['pending', 'uploading']] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ['$documents.driveSync.state', 'failed'] }, 1, 0] } },
        },
      },
    ]);
    return { inDrive: row?.inDrive ?? 0, waiting: row?.waiting ?? 0, failed: row?.failed ?? 0 };
  },
  async cancelAll() {
    await tenantModels().Policy.updateMany({ 'documents.driveSync.state': { $exists: true } }, { $unset: { 'documents.$[d].driveSync': 1 } }, { arrayFilters: [{ 'd.driveSync.state': { $exists: true } }], timestamps: false });
  },
  async retryFailed(now) {
    const r = await tenantModels().Policy.updateMany(
      { 'documents.driveSync.state': 'failed' },
      { $set: { 'documents.$[d].driveSync.state': 'pending', 'documents.$[d].driveSync.attempts': 0, 'documents.$[d].driveSync.nextAttemptAt': now } },
      { arrayFilters: [{ 'd.driveSync.state': 'failed' }], timestamps: false }
    );
    return r.modifiedCount;
  },
  async queueExisting(now, limit) {
    const { Policy } = tenantModels();
    const ids = (await Policy.find({ documents: { $elemMatch: onlyOnServer('') } }).select('_id').sort({ createdAt: 1 }).limit(limit).lean()).map((r) => r._id);
    if (!ids.length) return 0;
    const r = await Policy.updateMany({ _id: { $in: ids } }, { $set: { 'documents.$[d].driveSync': pendingSync(now) } }, { arrayFilters: [onlyOnServer('d.')], timestamps: false });
    return r.modifiedCount;
  },
  async onServer() {
    const [row] = await tenantModels().Policy.aggregate<{ n: number }>([
      { $match: { tenantId: getTenantId(), 'documents.0': { $exists: true } } },
      { $unwind: '$documents' },
      { $match: { 'documents.driveSync.state': { $exists: false }, 'documents.location.provider': { $ne: 'google_drive' } } },
      { $count: 'n' },
    ]);
    return row?.n ?? 0;
  },
  async resumeAfterFull(now) {
    const full = { 'd.driveSync.state': 'pending', 'd.driveSync.lastError': 'DRIVE_STORAGE_FULL' };
    const r = await tenantModels().Policy.updateMany({ documents: { $elemMatch: { 'driveSync.state': 'pending', 'driveSync.lastError': 'DRIVE_STORAGE_FULL' } } }, { $set: { 'documents.$[d].driveSync.nextAttemptAt': now } }, { arrayFilters: [full], timestamps: false });
    return r.modifiedCount;
  },
  async markMissing(fileId, change, now) {
    const { Policy } = tenantModels();
    const u = missingUpdates('location', fileId, change);
    const elem = (f: Record<string, unknown>) => Object.fromEntries(Object.entries(f).map(([k, v]) => [`d.${k}`, v]));
    const marked = (await Policy.updateMany({ 'documents.location.fileId': fileId, documents: { $elemMatch: u.mark } }, markSet('documents.$[d].location', u.reason, now), { arrayFilters: [elem(u.mark)], timestamps: false })).modifiedCount;
    const restored = u.restore ? (await Policy.updateMany({ 'documents.location.fileId': fileId, documents: { $elemMatch: u.restore } }, markUnset('documents.$[d].location'), { arrayFilters: [elem(u.restore)], timestamps: false })).modifiedCount : 0;
    return { marked, restored };
  },
  async missing() {
    const [row] = await tenantModels().Policy.aggregate<{ n: number }>([
      { $match: { tenantId: getTenantId(), 'documents.location.missingSince': { $exists: true } } },
      { $unwind: '$documents' },
      { $match: { 'documents.location.provider': 'google_drive', 'documents.location.missingSince': { $exists: true } } },
      { $count: 'n' },
    ]);
    return row?.n ?? 0;
  },
};

const commissionAttachments: SyncTarget = {
  kind: 'commission_attachment',
  model: () => tenantModels().CommissionPayment,
  syncPath: 'attachment.driveSync',
  locationPath: 'attachment.location',
  filter: (item, sync) => ({ _id: item.recordId, 'attachment.documentId': item.documentId, ...prefix('attachment.driveSync', sync) }),
  async due(now, limit) {
    const rows = await tenantModels().CommissionPayment.find({ $or: dueOr('attachment.driveSync', now) }).select('attachment').limit(limit).lean();
    return rows
      .filter((r) => r.attachment && isDue(r.attachment.driveSync, now))
      .map((r) => ({
        kind: 'commission_attachment' as const,
        recordId: r._id,
        documentId: r.attachment!.documentId,
        sync: r.attachment!.driveSync as DriveSync,
        sha256: null,
        fileName: /\.pdf$/i.test(r.attachment!.fileName) ? r.attachment!.fileName : `${r.attachment!.fileName}.pdf`,
        mimeType: 'application/pdf' as const,
        category: 'Commission',
        customerId: null,
        policyId: null,
        storageKey: null,
      }));
  },
  readLocal: (item) => getDocumentStore().open(tenantIdString(), item.documentId),
  removeLocal: (item) => getDocumentStore().remove(tenantIdString(), item.documentId),
  async counts() {
    const { CommissionPayment } = tenantModels();
    const [inDrive, waiting, failed] = await Promise.all([
      CommissionPayment.countDocuments({ 'attachment.location.provider': 'google_drive' }),
      CommissionPayment.countDocuments({ 'attachment.driveSync.state': { $in: ['pending', 'uploading'] } }),
      CommissionPayment.countDocuments({ 'attachment.driveSync.state': 'failed' }),
    ]);
    return { inDrive, waiting, failed };
  },
  async cancelAll() {
    await tenantModels().CommissionPayment.updateMany({ 'attachment.driveSync.state': { $exists: true } }, { $unset: { 'attachment.driveSync': 1 } }, { timestamps: false });
  },
  async retryFailed(now) {
    const r = await tenantModels().CommissionPayment.updateMany({ 'attachment.driveSync.state': 'failed' }, { $set: { 'attachment.driveSync.state': 'pending', 'attachment.driveSync.attempts': 0, 'attachment.driveSync.nextAttemptAt': now } }, { timestamps: false });
    return r.modifiedCount;
  },
  async queueExisting(now, limit) {
    const { CommissionPayment } = tenantModels();
    const ids = (await CommissionPayment.find(ATTACHMENT_ON_SERVER).select('_id').sort({ createdAt: 1 }).limit(limit).lean()).map((r) => r._id);
    if (!ids.length) return 0;
    return (await CommissionPayment.updateMany({ _id: { $in: ids }, ...ATTACHMENT_ON_SERVER }, { $set: { 'attachment.driveSync': pendingSync(now) } }, { timestamps: false })).modifiedCount;
  },
  onServer: () => tenantModels().CommissionPayment.countDocuments(ATTACHMENT_ON_SERVER),
  async resumeAfterFull(now) {
    const r = await tenantModels().CommissionPayment.updateMany({ 'attachment.driveSync.state': 'pending', 'attachment.driveSync.lastError': 'DRIVE_STORAGE_FULL' }, { $set: { 'attachment.driveSync.nextAttemptAt': now } }, { timestamps: false });
    return r.modifiedCount;
  },
  markMissing: (fileId, change, now) => markSingle(tenantModels().CommissionPayment, 'attachment.location', fileId, change, now),
  missing: () => tenantModels().CommissionPayment.countDocuments({ 'attachment.location.provider': 'google_drive', 'attachment.location.missingSince': { $exists: true } }),
};

export const SYNC_TARGETS: readonly SyncTarget[] = [customerFiles, policyDocuments, commissionAttachments];

/**
 * The driveSync to give a NEW upload of this kind in the current tenant, or undefined (it stays on
 * the server only, as before): Drive calls must be allowed, the kind eligible (never the customer's
 * vault) and the tenant must have a connected Google account.
 */
export const queueForDrive = async (kind: DocumentClass, now = new Date()): Promise<DriveSync | undefined> => {
  if (!isDriveEligible(kind) || !driveCallsAllowed()) return undefined;
  const tenantId = getTenantId();
  if (!tenantId) return undefined;
  if (!(await StorageAccount.exists({ tenantId, status: 'connected' }))) return undefined;
  return pendingSync(now);
};

/**
 * Where a document is, for lists: on the server, in Drive, being copied, copying failed (kept on the
 * server), or in Drive but trashed / deleted / changed there (Drive change feed).
 */
export type StorageBadge = 'server' | 'drive' | 'drive_missing' | 'copying' | 'copy_failed';
export const storageBadge = (record: { location?: { provider?: string; missingSince?: Date | null } | null; driveSync?: { state?: string } | null }): StorageBadge =>
  record.location?.provider === 'google_drive'
    ? record.location.missingSince
      ? 'drive_missing'
      : 'drive'
    : record.driveSync?.state === 'failed'
      ? 'copy_failed'
      : record.driveSync?.state
        ? 'copying'
        : 'server';

/**
 * Totals over every target (settings page). onServer: still only on the server, to be moved to Drive.
 * missing: in Drive, but trashed, deleted or changed there (included in inDrive).
 */
export const documentTotals = async () => {
  const all = await Promise.all(SYNC_TARGETS.map(async (t) => ({ ...(await t.counts()), onServer: await t.onServer(), missing: await t.missing() })));
  return all.reduce((a, b) => ({ inDrive: a.inDrive + b.inDrive, waiting: a.waiting + b.waiting, failed: a.failed + b.failed, onServer: a.onServer + b.onServer, missing: a.missing + b.missing }), { inDrive: 0, waiting: 0, failed: 0, onServer: 0, missing: 0 });
};
