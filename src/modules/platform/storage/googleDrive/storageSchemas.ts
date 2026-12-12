/**
 * Schemas for Google Drive storage metadata (compliance-gated; docs/GOOGLE-DRIVE-COMPLIANCE.md).
 * Registered on the platform connection by ../storageModels.ts. The collections stay empty while
 * GOOGLE_DRIVE_STORAGE_MODE=off: nothing can connect an account or create a folder then.
 *
 * storageaccounts (platform database)
 * - ONE connected Google account per tenant (partial unique index on tenantId where active=true).
 *   No second account, no allocation across accounts, no rotation: Google's policy forbids using
 *   multiple accounts to bypass Drive account limits. When the account is full, uploads stay on the
 *   server and the admin is told (the tenant can buy more Google storage).
 * - A Google account (googleUserId = OIDC `sub`) belongs to exactly one tenant, ever (unique index),
 *   so two tenants can never share a Drive or reach each other's files through it.
 * - No token here: the refresh token is in `credentials` (driveTokens.ts).
 *
 * storagefolders (platform database, next to the account they belong to)
 * - Maps a logical key (e.g. `customer:<id>:kyc`) to the Drive folder id, unique per account, so
 *   parallel uploads never make duplicate folders. Folders are found by id, never by name. Keys hold
 *   only ids, never names. Removed with the account's tenant.
 *
 * locationSchema: the `location` sub-document of a stored file (customerfiles, policy.documents[],
 *   commissionpayments.attachment). Absent = server disk (every existing record).
 * driveSyncSchema: a new upload waiting to be copied to the tenant's Drive (the file stays on the
 *   server until Google confirmed the copy and its checksum; see jobs/driveSync.job.ts).
 */
import { Schema, Types } from 'mongoose';

export const STORAGE_ACCOUNT_STATUSES = ['connected', 'needs_reconnect', 'disconnected'] as const;
export type StorageAccountStatus = (typeof STORAGE_ACCOUNT_STATUSES)[number];

export interface IStorageAccount {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  provider: 'google_drive';
  googleUserId: string;
  email: string;
  status: StorageAccountStatus;
  /** true while connected or needs_reconnect; drives the one-account-per-tenant index. */
  active: boolean;
  rootFolderId: string | null;
  quota: { limit: number | null; usage: number; usageInDrive: number; checkedAt: Date | null };
  lastWarningLevel: number | null;
  /** The last problem the account had (storage full, access revoked...), cleared by a success. */
  lastError: { code: string; at: Date } | null;
  connectedBy: Types.ObjectId;
  connectedAt: Date;
  disconnectedAt: Date | null;
  /** Drive change feed (jobs/driveChanges.ts): where the next read starts, and when it last ran. Not secret. */
  changes?: { token: string | null; checkedAt: Date | null } | null;
  createdAt: Date;
  updatedAt: Date;
}

const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;

export const storageAccountSchema = new Schema<IStorageAccount>(
  {
    tenantId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    provider: { type: String, enum: ['google_drive'], required: true, immutable: true },
    googleUserId: { type: String, required: true, immutable: true, match: /^[0-9A-Za-z_-]{1,255}$/ },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    // Setting the status also sets `active`, so the two can never disagree.
    status: {
      type: String,
      enum: STORAGE_ACCOUNT_STATUSES,
      required: true,
      set(this: { active?: boolean }, value: StorageAccountStatus) {
        this.active = value !== 'disconnected';
        return value;
      },
    },
    active: { type: Boolean, required: true },
    rootFolderId: { type: String, default: null, match: DRIVE_ID },
    quota: {
      limit: { type: Number, default: null },
      usage: { type: Number, default: 0 },
      usageInDrive: { type: Number, default: 0 },
      checkedAt: { type: Date, default: null },
    },
    // Not `enum: [null, ...]`: some mongoose versions crash at startup on a null first enum value.
    lastWarningLevel: {
      type: Number,
      default: null,
      validate: { validator: (v: number | null) => v === null || [70, 80, 90, 95].includes(v), message: 'lastWarningLevel must be null, 70, 80, 90 or 95' },
    },
    lastError: { type: new Schema({ code: { type: String, match: /^[A-Z_]{1,60}$/, required: true }, at: { type: Date, required: true } }, { _id: false }), default: null },
    connectedBy: { type: Schema.Types.ObjectId, required: true },
    connectedAt: { type: Date, required: true },
    disconnectedAt: { type: Date, default: null },
    changes: { type: new Schema({ token: { type: String, default: null, match: /^[A-Za-z0-9_-]{1,200}$/ }, checkedAt: { type: Date, default: null } }, { _id: false }), default: null },
  },
  { timestamps: true, strict: 'throw', toJSON: { versionKey: false } }
);
// One active account per tenant: no sharding of storage across accounts.
storageAccountSchema.index({ tenantId: 1 }, { unique: true, partialFilterExpression: { active: true } });
// A Google account is bound to one tenant for good.
storageAccountSchema.index({ googleUserId: 1 }, { unique: true });
// Updates through queries (updateOne / findOneAndUpdate) must set `status` and `active` together;
// documents keep them in step through the setter and this hook.
storageAccountSchema.pre('validate', function () {
  this.active = this.status !== 'disconnected';
});

export interface IStorageFolder {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  accountId: Types.ObjectId;
  key: string;
  folderId: string;
  createdAt: Date;
}

export const storageFolderSchema = new Schema<IStorageFolder>(
  {
    tenantId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    accountId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    key: { type: String, required: true, immutable: true, match: /^[a-z]+(:[a-z0-9_-]+){0,3}$/, maxlength: 120 },
    folderId: { type: String, required: true, immutable: true, match: DRIVE_ID },
  },
  { timestamps: { createdAt: true, updatedAt: false }, strict: 'throw' }
);
storageFolderSchema.index({ accountId: 1, key: 1 }, { unique: true });

export const locationSchema = new Schema(
  {
    provider: { type: String, enum: ['local', 'google_drive'], required: true },
    accountId: { type: Schema.Types.ObjectId, default: null },
    fileId: { type: String, default: null, match: DRIVE_ID },
    folderId: { type: String, default: null, match: DRIVE_ID },
    md5: { type: String, default: null, match: /^[a-f0-9]{32}$/ },
    // Set by the Drive change feed (driveChanges.ts) when the file was trashed, deleted or changed in
    // Drive; removed again when it is back unchanged. The record and its location are kept.
    missingSince: { type: Date, default: undefined },
    missingReason: { type: String, enum: ['trashed', 'deleted', 'changed'], default: undefined },
  },
  { _id: false }
);

export const DRIVE_SYNC_STATES = ['pending', 'uploading', 'failed'] as const;
export type DriveSyncState = (typeof DRIVE_SYNC_STATES)[number];

export interface DriveSync {
  state: DriveSyncState;
  attempts: number;
  nextAttemptAt: Date;
  /** uploading: until when this worker run holds the item (a crashed run's item is taken again after it). */
  leaseUntil: Date | null;
  /** The Drive file id reserved before the first upload attempt: a retry re-uses it, so it never makes a second copy. */
  fileId: string | null;
  lastError: string | null;
  queuedAt: Date;
}

export const driveSyncSchema = new Schema(
  {
    state: { type: String, enum: DRIVE_SYNC_STATES, required: true },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, required: true },
    leaseUntil: { type: Date, default: null },
    fileId: { type: String, default: null, match: DRIVE_ID },
    lastError: { type: String, default: null, match: /^[A-Z_]{1,60}$/ },
    queuedAt: { type: Date, required: true },
  },
  { _id: false }
);

export interface IOAuthState {
  _id: Types.ObjectId;
  stateHash: string;
  tenantId: Types.ObjectId;
  userId: Types.ObjectId;
  /** SHA-256 of the random value in the browser cookie set when the connection started. */
  browserHash: string;
  /** The PKCE verifier, encrypted (credentialCipher, purpose google-drive-oauth-verifier, owner = stateHash prefix). */
  verifier: { keyVersion: number; iv: string; tag: string; ciphertext: string };
  expiresAt: Date;
}

/** Pending Google connections (single use, 10 minutes; MongoDB removes expired ones). */
export const oauthStateSchema = new Schema<IOAuthState>(
  {
    stateHash: { type: String, required: true, unique: true, match: /^[a-f0-9]{64}$/ },
    tenantId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    browserHash: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
    verifier: { keyVersion: { type: Number, required: true }, iv: { type: String, required: true }, tag: { type: String, required: true }, ciphertext: { type: String, required: true } },
    expiresAt: { type: Date, required: true },
  },
  { strict: 'throw' }
);
oauthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
