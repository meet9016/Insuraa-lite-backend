/**
 * Drive change feed: notices documents that were trashed, deleted or changed in the agency's Google
 * Drive outside Insuraa, without scanning the Drive. Run by the Drive background job
 * (jobs/driveSync.job.ts) at most every CHANGES_EVERY_MS per connected account, in the agency's context.
 *
 * - Google keeps a change feed per account; Insuraa stores only its position (storageaccounts
 *   changes.token, not secret). Under drive.file the feed lists only files Insuraa created, so
 *   nothing else in the agency's Drive is ever seen.
 * - The first run only records the position (nothing before the connection is replayed).
 * - For each changed file: the kept copy and the "verified" answer are dropped from this process's
 *   cache (documentCache.ts), so the next open asks Google again; documents stored as that file are
 *   marked missing (trashed / deleted / changed: MD5 differs) or, back unchanged, unmarked. Lists show
 *   it (storageBadge 'drive_missing') and Settings counts it. Records and locations are never removed.
 * - Uploads Insuraa itself makes also appear in the feed: same MD5, so nothing is marked.
 * - Failures never touch documents or the copy job: the position stays, the next run tries again.
 *   A position Google refuses is forgotten, and the feed starts again from "now".
 */
import { getTenantId } from '../../../core/context/requestContext.js';
import { forgetFile } from './documentCache.js';
import { SYNC_TARGETS } from './driveDocuments.js';
import { accountRef, clientFor, driveCaches } from './driveRuntime.js';
import { DriveError } from './googleDrive/driveErrors.js';
import { IStorageAccount } from './googleDrive/storageSchemas.js';
import { markNeedsReconnect } from './storageAccount.service.js';
import { StorageAccount } from './storageModels.js';

/** How often an account's feed is read (the job itself runs every minute). */
export const CHANGES_EVERY_MS = 5 * 60_000;
/** At most this many pages (1000 changes each) per run; the rest is read on the next run. */
const MAX_PAGES = 10;

export interface ChangesReport {
  /** The feed was started (first run): its position was stored, nothing read. */
  started: boolean;
  changes: number;
  marked: number;
  restored: number;
  error: string | null;
}

export const changesDue = (account: Pick<IStorageAccount, 'changes'>, now: Date) => !account.changes?.checkedAt || now.getTime() - account.changes.checkedAt.getTime() >= CHANGES_EVERY_MS;

const savePosition = (account: Pick<IStorageAccount, '_id'>, token: string | null, now: Date) =>
  StorageAccount.updateOne({ _id: account._id, status: 'connected' }, { $set: { changes: { token, checkedAt: now } } });

/** Reads the account's change feed once (in the agency's context). */
export const pollDriveChanges = async (account: IStorageAccount, now = new Date()): Promise<ChangesReport> => {
  const report: ChangesReport = { started: false, changes: 0, marked: 0, restored: 0, error: null };
  const tenantId = getTenantId()?.toString();
  if (account.status !== 'connected' || !tenantId || tenantId !== account.tenantId.toString()) return report;
  const accountId = account._id.toString();
  const client = clientFor(accountRef(account));
  try {
    let page = account.changes?.token ?? null;
    if (!page) {
      await savePosition(account, await client.changesStartToken(), now);
      report.started = true;
      return report;
    }
    for (let i = 0; i < MAX_PAGES; i++) {
      const r = await client.changes(page);
      for (const ch of r.changes) {
        report.changes++;
        forgetFile(driveCaches(), tenantId, accountId, ch.fileId);
        const props = ch.file?.appProperties;
        // Only Insuraa documents of this agency (its folders carry no insuraaDoc).
        if (!ch.removed && (props?.insuraaTenant !== tenantId || !props?.insuraaDoc)) continue;
        const change = ch.removed ? ({ gone: 'deleted' } as const) : ch.file?.trashed ? ({ gone: 'trashed' } as const) : ch.file?.md5Checksum ? { md5: ch.file.md5Checksum } : null;
        if (!change) continue;
        for (const target of SYNC_TARGETS) {
          const done = await target.markMissing(ch.fileId, change, now);
          report.marked += done.marked;
          report.restored += done.restored;
        }
      }
      if (r.next) {
        page = r.next;
        continue;
      }
      page = r.newStart ?? page;
      break;
    }
    await savePosition(account, page, now);
  } catch (error) {
    const code = error instanceof DriveError ? error.code : 'SYNC_ERROR';
    report.error = code;
    if (code === 'DRIVE_ACCESS_REVOKED') await markNeedsReconnect(account).catch(() => undefined);
    // A position Google no longer accepts: start again from now on the next run.
    else if (error instanceof DriveError && !error.retryable && code !== 'DRIVE_DISABLED' && code !== 'DRIVE_COMPLIANCE_PENDING') await savePosition(account, null, now).catch(() => undefined);
    else await StorageAccount.updateOne({ _id: account._id, status: 'connected' }, { $set: { 'changes.checkedAt': now } }).catch(() => undefined);
  }
  return report;
};
