/**
 * Google Drive document provider: the same jobs as the server-disk stores (vault.storage.ts
 * LocalVaultStore, policyDocuments.ts LocalDocumentStore): put a checked file, open it as a stream,
 * remove it, plus a health check. Used by the background copy (jobs/driveSync.job.ts) and by
 * documentStorage.ts when a document's location is Google Drive.
 *
 * Isolation, checked before ANY Drive call:
 * - The account must belong to the tenant of the current request (tenantId from the request
 *   context, never from client input) and be connected.
 * - A location may only be opened or removed with the account it names.
 * - Only Drive-eligible kinds (storageLocation.ts): never the customer's own vault.
 * - On open, the file's private appProperties must name the same tenant and document; a file that
 *   does not (moved, replaced, or another tenant's) is refused.
 * Privacy: files are created private in the tenant's own Drive; no sharing call exists (driveHttp.ts);
 * content always flows through Insuraa's permission-checked endpoints, never a Drive link.
 * Delete moves the file to the Drive trash (recoverable by the tenant), never a permanent delete.
 *
 * Folders (found by stored id, never by name; names use the existing customer code and policy number):
 *   Insuraa/Customers/<CODE> - <Name>/KYC & Identity | Policies/<policy number> | Claims |
 *     Payments & Receipts | Medical | Other
 *   Insuraa/Agency/Commission Payments
 */
import { Readable } from 'node:stream';
import { DocumentClass, GoogleDriveLocation, isDriveEligible } from '../storageLocation.js';
import { DriveClient } from './driveClient.js';
import { DriveError } from './driveErrors.js';

export interface DriveAccountRef {
  _id: string;
  tenantId: string;
  status: 'connected' | 'needs_reconnect' | 'disconnected';
  rootFolderId: string | null;
}

/** Folder ids by logical key, unique per account (storagefolders). save() returns the stored id if another upload won the race. */
export interface FolderStore {
  find(accountId: string, key: string): Promise<string | null>;
  save(accountId: string, key: string, folderId: string): Promise<string>;
}

export class MemoryFolderStore implements FolderStore {
  readonly rows = new Map<string, string>();
  async find(accountId: string, key: string) {
    return this.rows.get(`${accountId}|${key}`) ?? null;
  }
  async save(accountId: string, key: string, folderId: string) {
    const k = `${accountId}|${key}`;
    if (!this.rows.has(k)) this.rows.set(k, folderId);
    return this.rows.get(k)!;
  }
}

/** Drive-safe folder name: no path or control characters, single spaces, at most 100 characters. */
export const folderName = (name: string) =>
  name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩/\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || 'Unnamed';

/** Which section folder a category goes to. */
export const SECTION_OF: Record<string, { key: string; name: string }> = {
  KYC: { key: 'kyc', name: 'KYC & Identity' },
  Identity: { key: 'kyc', name: 'KYC & Identity' },
  'Policy Document': { key: 'policies', name: 'Policies' },
  'Policy Schedule': { key: 'policies', name: 'Policies' },
  Endorsement: { key: 'policies', name: 'Policies' },
  Proposal: { key: 'policies', name: 'Policies' },
  Receipt: { key: 'payments', name: 'Payments & Receipts' },
  Medical: { key: 'medical', name: 'Medical' },
  Claim: { key: 'claims', name: 'Claims' },
  Other: { key: 'other', name: 'Other' },
};

const ID = /^[a-f0-9]{24}$/;
/** Insuraa document ids: ObjectIds (agency files) or 32-hex document-store ids (policy PDFs, attachments). */
const DOC_ID = /^([a-f0-9]{24}|[a-f0-9]{32})$/;

export interface PutInput {
  account: DriveAccountRef;
  kind: DocumentClass;
  /** The document record's id in Insuraa. */
  documentId: string;
  customer?: { id: string; code: string | null; name: string };
  /** The policy a policy document belongs to (its own folder under Policies). */
  policy?: { id: string; number: string } | null;
  category: string;
  fileName: string;
  mimeType: 'application/pdf' | 'image/jpeg' | 'image/png';
  /** The content of a file that already passed inspectUpload and the malware scan. */
  bytes: Buffer;
  /** A Drive id reserved earlier (reserveId) for this document: repeated uploads never make a second copy. */
  fileId?: string | null;
}

export class GoogleDriveProvider {
  constructor(private readonly deps: { client: (account: DriveAccountRef) => DriveClient; folders: FolderStore; currentTenantId: () => string | null }) {}

  private check(account: DriveAccountRef, kind?: DocumentClass) {
    const tenantId = this.deps.currentTenantId();
    if (!tenantId || !ID.test(tenantId) || account.tenantId !== tenantId) throw new DriveError('DRIVE_TENANT_MISMATCH', 'This storage account belongs to another organization.');
    if (account.status !== 'connected') throw new DriveError(account.status === 'needs_reconnect' ? 'DRIVE_ACCESS_REVOKED' : 'DRIVE_ACCOUNT_NOT_CONNECTED', 'The Google account is not connected.');
    if (kind && !isDriveEligible(kind)) throw new DriveError('DRIVE_DOCUMENT_CLASS_NOT_ALLOWED', 'This kind of document is never stored in Google Drive.');
    return tenantId;
  }

  private checkLocation(account: DriveAccountRef, loc: GoogleDriveLocation) {
    const tenantId = this.check(account);
    if (loc.provider !== 'google_drive' || loc.accountId !== account._id) throw new DriveError('DRIVE_TENANT_MISMATCH', 'The document is not stored in this account.');
    return tenantId;
  }

  /** Finds or creates the folder for a logical key under a parent (race-safe through the folder store). */
  private async folder(account: DriveAccountRef, client: DriveClient, key: string, name: string, parentId: string | null, tenantId: string): Promise<string> {
    const known = await this.deps.folders.find(account._id, key);
    if (known) return known;
    const created = await client.createFolder(folderName(name), parentId, { insuraaTenant: tenantId, insuraaFolder: key });
    const winner = await this.deps.folders.save(account._id, key, created);
    if (winner !== created) await client.trash(created).catch(() => undefined); // lost the race: keep one folder
    return winner;
  }

  private async targetFolder(input: PutInput, client: DriveClient, tenantId: string): Promise<string> {
    const a = input.account;
    const root = await this.folder(a, client, 'root', 'Insuraa', a.rootFolderId, tenantId);
    if (input.kind === 'commission_attachment') {
      const agency = await this.folder(a, client, 'agency', 'Agency', root, tenantId);
      return this.folder(a, client, 'agency:commissions', 'Commission Payments', agency, tenantId);
    }
    if (!input.customer || !ID.test(input.customer.id)) throw new DriveError('DRIVE_BAD_REQUEST', 'A customer is required for this document.');
    const customers = await this.folder(a, client, 'customers', 'Customers', root, tenantId);
    const label = input.customer.code ? `${input.customer.code} - ${input.customer.name}` : input.customer.name;
    const person = await this.folder(a, client, `customer:${input.customer.id}`, label, customers, tenantId);
    const section = input.kind === 'policy_document' ? SECTION_OF['Policy Document'] : (SECTION_OF[input.category] ?? SECTION_OF.Other);
    const sectionId = await this.folder(a, client, `customer:${input.customer.id}:${section.key}`, section.name, person, tenantId);
    if (section.key !== 'policies' || !input.policy) return sectionId;
    if (!ID.test(input.policy.id)) throw new DriveError('DRIVE_BAD_REQUEST', 'Invalid policy id.');
    return this.folder(a, client, `customer:${input.customer.id}:policies:${input.policy.id}`, input.policy.number, sectionId, tenantId);
  }

  /** A Drive file id reserved for one document; the caller stores it before calling put(). */
  async reserveId(account: DriveAccountRef): Promise<string> {
    this.check(account);
    return this.deps.client(account).generateId();
  }

  /** Uploads a checked file into the tenant's Drive and returns its location (verified checksum). */
  async put(input: PutInput): Promise<GoogleDriveLocation> {
    const tenantId = this.check(input.account, input.kind);
    if (!DOC_ID.test(input.documentId)) throw new DriveError('DRIVE_BAD_REQUEST', 'Invalid document id.');
    const client = this.deps.client(input.account);
    const folderId = await this.targetFolder(input, client, tenantId);
    const { id, md5 } = await client.upload({ name: folderName(input.fileName), mimeType: input.mimeType, parentId: folderId, appProperties: { insuraaTenant: tenantId, insuraaDoc: input.documentId, insuraaKind: input.kind }, bytes: input.bytes, id: input.fileId ?? undefined });
    return { provider: 'google_drive', accountId: input.account._id, fileId: id, folderId, md5 };
  }

  /** The file's content, after checking it is still this tenant's document and unchanged. */
  async open(account: DriveAccountRef, loc: GoogleDriveLocation, documentId: string): Promise<Readable> {
    const tenantId = this.checkLocation(account, loc);
    const client = this.deps.client(account);
    const meta = await client.metadata(loc.fileId);
    if (meta.trashed) throw new DriveError('DRIVE_FILE_MISSING', 'The file was moved to the Google Drive trash.');
    if (meta.appProperties?.insuraaTenant !== tenantId || meta.appProperties?.insuraaDoc !== documentId) throw new DriveError('DRIVE_TENANT_MISMATCH', 'The Drive file does not belong to this document.');
    if (meta.md5Checksum !== loc.md5) throw new DriveError('DRIVE_CHECKSUM_MISMATCH', 'The file was changed in Google Drive after it was stored.');
    return client.download(loc.fileId);
  }

  /** Moves the file to the tenant's Drive trash (after Insuraa's own retention period). */
  async remove(account: DriveAccountRef, loc: GoogleDriveLocation): Promise<void> {
    this.checkLocation(account, loc);
    await this.deps.client(account).trash(loc.fileId);
  }

  /** Reachability and storage use of the account (for the storage monitor). */
  async health(account: DriveAccountRef) {
    this.check(account);
    const q = await this.deps.client(account).about();
    const percentUsed = q.limit ? Math.round((q.usage / q.limit) * 1000) / 10 : null;
    return { ok: true as const, ...q, percentUsed };
  }
}

/** The warning level reached for a usage percentage (70 / 80 / 90 / 95), once per level. */
export const quotaWarningLevel = (percentUsed: number | null): 70 | 80 | 90 | 95 | null =>
  percentUsed === null ? null : percentUsed >= 95 ? 95 : percentUsed >= 90 ? 90 : percentUsed >= 80 ? 80 : percentUsed >= 70 ? 70 : null;
