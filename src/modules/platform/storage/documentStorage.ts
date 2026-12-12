/**
 * Opens a stored document from where its record says it is (storageLocation.ts locationOf):
 * the server disk (every existing document; unchanged) or the agency's Google Drive.
 *
 * Callers have already checked who may see the record (customerRecords, policyScope, ...); this
 * only fetches the bytes. Drive content is streamed through Insuraa, never as a Drive link. The
 * account must be the current tenant's own (StorageAccount.tenantId = request tenant) - a location
 * naming another tenant's account is refused as "not found", and the provider checks the file's
 * private tenant/document markers and checksum (driveProvider.ts open()).
 *
 * prepareStored() does the same checks without reading anything yet: the caller can then answer
 * "not modified" (documentDelivery.ts) without touching the disk or Google, or read one byte range.
 */
import { Readable } from 'node:stream';
import { Types } from 'mongoose';
import { getContext, getTenantId, runWithContext } from '../../../core/context/requestContext.js';
import { ApiError } from '../../../core/http/apiError.js';
import { ByteRange } from './googleDrive/driveClient.js';
import { DriveError } from './googleDrive/driveErrors.js';
import { OpenedContent } from './googleDrive/driveProvider.js';
import { accountRef, driveProvider } from './driveRuntime.js';
import { locationOf } from './storageLocation.js';
import { audit, markNeedsReconnect } from './storageAccount.service.js';
import { StorageAccount } from './storageModels.js';

const NOT_CONNECTED = "This document is stored in your agency's Google Drive, which is not connected right now. An admin can reconnect it in Settings.";

/** Turns a Drive failure into the answer for the person opening the document. */
const toApiError = (e: DriveError): ApiError => {
  switch (e.code) {
    case 'DRIVE_FILE_MISSING':
      return new ApiError(404, 'This document is no longer in Google Drive (it was deleted or moved to the trash there).', undefined, e.code);
    case 'DRIVE_CHECKSUM_MISMATCH':
      return ApiError.conflict('This document was changed in Google Drive after it was saved, so Insuraa will not show it.', e.code);
    case 'DRIVE_TENANT_MISMATCH':
      return ApiError.notFound('Document not found');
    case 'DRIVE_ACCESS_REVOKED':
    case 'DRIVE_ACCOUNT_NOT_CONNECTED':
      return ApiError.conflict(NOT_CONNECTED, e.code);
    case 'DRIVE_DISABLED':
    case 'DRIVE_COMPLIANCE_PENDING':
    case 'DRIVE_MISCONFIGURED':
      return ApiError.serviceUnavailable('Documents stored in Google Drive cannot be opened right now.', e.code);
    default:
      return ApiError.serviceUnavailable('Google Drive did not answer. Try again in a moment.', e.code);
  }
};

/** A stored document found and allowed, not read yet. */
export interface StoredContent {
  /** 'server' or 'google_drive' (where open() will read from). */
  provider: 'local' | 'google_drive';
  /**
   * Reads the whole document, or one inclusive byte range already checked against its size.
   * null: the server copy is missing (as the stores answer).
   */
  open(range?: ByteRange | null): Promise<OpenedContent | null>;
}

/**
 * Checks where the document is and, for Drive, that the agency's account is its own and connected;
 * reads nothing. `local` opens the server copy (optionally a byte range). open() runs in the request
 * context of this call, so it may be called later (e.g. by the controller, outside the service).
 */
export const prepareStored = async (record: { location?: unknown }, documentId: string, local: (range?: ByteRange | null) => Promise<Readable | null>): Promise<StoredContent> => {
  const loc = locationOf(record);
  if (loc.provider === 'local') {
    return {
      provider: 'local',
      async open(range) {
        const stream = await local(range ?? null);
        return stream ? { stream, status: range ? 206 : 200, source: 'server' } : null;
      },
    };
  }
  const tenantId = getTenantId();
  if (!tenantId) throw ApiError.notFound('Document not found');
  const account = await StorageAccount.findOne({ _id: new Types.ObjectId(loc.accountId), tenantId }).lean();
  if (!account) throw ApiError.notFound('Document not found');
  if (account.status !== 'connected') throw ApiError.conflict(NOT_CONNECTED, 'DRIVE_ACCOUNT_NOT_CONNECTED');
  const ctx = getContext()!;
  const userId = ctx.userId?.toString() ?? null;
  return {
    provider: 'google_drive',
    open: (range) =>
      runWithContext(ctx, async () => {
        try {
          return await driveProvider().openContent(accountRef(account), loc, documentId, range ?? null);
        } catch (error) {
          if (!(error instanceof DriveError)) throw error;
          if (error.code === 'DRIVE_ACCESS_REVOKED') await markNeedsReconnect(account);
          await audit({ action: error.code === 'DRIVE_TENANT_MISMATCH' ? 'document.access_denied' : 'document.download_failed', tenantId: tenantId.toString(), userId, storageAccountId: account._id.toString(), documentId: /^[a-f0-9]{24}$/.test(documentId) ? documentId : null, code: error.code });
          throw toApiError(error);
        }
      }),
  };
};

/**
 * The document's content. `local` opens the server copy (the store the record has always used).
 * Returns null when a server copy is missing, like the stores do.
 */
export const openStored = async (record: { location?: unknown }, documentId: string, local: () => Promise<Readable | null>): Promise<Readable | null> =>
  (await (await prepareStored(record, documentId, () => local())).open())?.stream ?? null;

/**
 * Removes a stored document's content: server copy as before, or to the Drive trash (recoverable by
 * the agency there). A Drive account that is not connected leaves the file where it is.
 */
export const removeStored = async (record: { location?: unknown }, local: () => Promise<void>): Promise<boolean> => {
  const loc = locationOf(record);
  if (loc.provider === 'local') {
    await local();
    return true;
  }
  const tenantId = getTenantId();
  if (!tenantId) return false;
  const account = await StorageAccount.findOne({ _id: new Types.ObjectId(loc.accountId), tenantId }).lean();
  if (!account || account.status !== 'connected') return false;
  try {
    await driveProvider().remove(accountRef(account), loc);
  } catch (error) {
    if (error instanceof DriveError && error.code === 'DRIVE_FILE_MISSING') return true;
    if (error instanceof DriveError && error.code === 'DRIVE_ACCESS_REVOKED') await markNeedsReconnect(account);
    return false;
  }
  await audit({ action: 'document.trashed_in_drive', tenantId: tenantId.toString(), storageAccountId: account._id.toString() });
  return true;
};
