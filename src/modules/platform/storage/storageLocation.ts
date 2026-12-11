/**
 * Where a stored document lives, and which kinds of document may ever leave the server.
 * Part of the compliance-gated Google Drive storage (docs/GOOGLE-DRIVE-COMPLIANCE.md).
 *
 * - Every existing record has no `location`: it is on the server disk ('local') and keeps its exact
 *   storageKey / documentId. Nothing is migrated, moved, copied, duplicated or reassigned.
 * - A location is set once, by the background copy of a NEW upload (jobs/driveSync.job.ts); no
 *   migration of existing documents exists.
 * - The customer's own vault (documents the customer uploads in the app) NEVER goes to an agency's
 *   Google Drive: the agency owner could then read documents the customer never shared.
 * - Only the server decides the location; it never comes from client input.
 */

/** The kinds of stored document, by the record that owns them. */
export const DOCUMENT_CLASSES = ['agency_customer_file', 'policy_document', 'commission_attachment', 'customer_vault'] as const;
export type DocumentClass = (typeof DOCUMENT_CLASSES)[number];

/** Kinds that may be stored in the tenant's Google Drive once the integration is approved and finished. */
const DRIVE_ELIGIBLE: ReadonlySet<DocumentClass> = new Set(['agency_customer_file', 'policy_document', 'commission_attachment']);

export const isDriveEligible = (kind: DocumentClass): boolean => DRIVE_ELIGIBLE.has(kind);

export interface LocalLocation {
  provider: 'local';
}
export interface GoogleDriveLocation {
  provider: 'google_drive';
  /** storageaccounts _id (platform database), always of the record's own tenant. */
  accountId: string;
  /** Drive file id; only the server holds it, it is never sent to a browser. */
  fileId: string;
  folderId: string;
  /** MD5 Google reported after upload, checked against our own. */
  md5: string;
}
export type StorageLocation = LocalLocation | GoogleDriveLocation;

const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
const OBJECT_ID = /^[a-f0-9]{24}$/;
const MD5 = /^[a-f0-9]{32}$/;

/**
 * The location of a stored record. A record without `location` (every record that exists today)
 * is on the server disk. An unknown or malformed location is an error, never a guess.
 */
export const locationOf = (record: { location?: unknown }): StorageLocation => {
  const loc = record.location as (Omit<Partial<GoogleDriveLocation>, 'provider'> & { provider?: unknown }) | null | undefined;
  if (loc === undefined || loc === null) return { provider: 'local' };
  if (loc.provider === 'local') return { provider: 'local' };
  if (loc.provider === 'google_drive') {
    // Stored as an ObjectId; compared as its 24-hex string.
    const accountId = loc.accountId !== null && typeof loc.accountId === 'object' && typeof (loc.accountId as { toHexString?: unknown }).toHexString === 'function' ? String(loc.accountId) : loc.accountId;
    if (typeof accountId !== 'string' || !OBJECT_ID.test(accountId)) throw new Error('Invalid storage location: account.');
    if (typeof loc.fileId !== 'string' || !DRIVE_ID.test(loc.fileId)) throw new Error('Invalid storage location: file.');
    if (typeof loc.folderId !== 'string' || !DRIVE_ID.test(loc.folderId)) throw new Error('Invalid storage location: folder.');
    if (typeof loc.md5 !== 'string' || !MD5.test(loc.md5)) throw new Error('Invalid storage location: checksum.');
    return { provider: 'google_drive', accountId, fileId: loc.fileId, folderId: loc.folderId, md5: loc.md5 };
  }
  throw new Error('Unknown storage provider.');
};

/**
 * Where a NEW upload ends up: Drive only when the compliance gate is open, the kind is eligible and
 * the tenant has a connected account (driveDocuments.ts queueForDrive applies the same rule; the
 * upload is first kept on the server and copied in the background).
 */
export const uploadTarget = (kind: DocumentClass, opts: { driveCallsAllowed: boolean; connectedAccountId: string | null }): 'local' | 'google_drive' => {
  if (!opts.driveCallsAllowed) return 'local';
  if (!isDriveEligible(kind)) return 'local';
  if (!opts.connectedAccountId) return 'local';
  return 'google_drive';
};
