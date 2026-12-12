/**
 * CustomerFile schema (tenant business data): a file the AGENCY keeps about a customer (KYC copy,
 * proposal form, endorsement, receipt, a note's attachment), optionally about one policy.
 *
 * Not the customer's own document vault (tenant/vault): that belongs to the customer, who decides
 * what staff may see. Policy PDFs read by Insuraa stay on policy.documents and are listed next to
 * these, never copied. The file itself is in the private document store; storageKey never leaves the
 * server. Deleting keeps the record (deletedAt); the file is purged after the retention period.
 * location: absent = the server disk (storageKey); google_drive = the agency's own Google Drive
 * (after the background copy verified it; platform/storage). driveSync: a copy waiting or failed.
 * Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';
import { DriveSync, driveSyncSchema, locationSchema } from '../../platform/storage/googleDrive/storageSchemas.js';

export const FILE_CATEGORIES = ['KYC', 'Identity', 'Policy Document', 'Policy Schedule', 'Endorsement', 'Proposal', 'Receipt', 'Medical', 'Claim', 'Other'] as const;
export type FileCategory = (typeof FILE_CATEGORIES)[number];

export interface ICustomerFile {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  customerId: Types.ObjectId;
  policyId?: Types.ObjectId | null;
  category: FileCategory;
  name: string;
  documentDate?: Date | null;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  pages?: number | null;
  createdBy: Types.ObjectId;
  updatedBy: Types.ObjectId;
  deletedAt?: Date | null;
  purgeAfter?: Date | null;
  purgedAt?: Date | null;
  location?: { provider: 'local' | 'google_drive'; accountId?: Types.ObjectId | null; fileId?: string | null; folderId?: string | null; md5?: string | null; missingSince?: Date | null; missingReason?: 'trashed' | 'deleted' | 'changed' | null } | null;
  driveSync?: DriveSync | null;
  createdAt: Date;
  updatedAt: Date;
}

export const customerFileSchema = new Schema<ICustomerFile>(
  {
    // Changed only by a confirmed customer merge.
    customerId: { type: Schema.Types.ObjectId, required: true },
    policyId: { type: Schema.Types.ObjectId, default: null },
    category: { type: String, enum: FILE_CATEGORIES, required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    documentDate: { type: Date, default: null },
    storageKey: { type: String, required: true, immutable: true, maxlength: 200 },
    mimeType: { type: String, required: true, maxlength: 60 },
    sizeBytes: { type: Number, required: true, min: 1 },
    sha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
    pages: { type: Number, default: null },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
    deletedAt: { type: Date, default: null },
    purgeAfter: { type: Date, default: null },
    purgedAt: { type: Date, default: null },
    location: { type: locationSchema, default: undefined },
    driveSync: { type: driveSyncSchema, default: undefined },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

customerFileSchema.plugin(tenantScopePlugin);
customerFileSchema.index({ tenantId: 1, customerId: 1, deletedAt: 1, createdAt: -1 });
customerFileSchema.index({ tenantId: 1, policyId: 1, deletedAt: 1 });
// The Drive change feed finds a document by its Drive file id (platform/storage/driveChanges.ts).
customerFileSchema.index({ tenantId: 1, 'location.fileId': 1 }, { partialFilterExpression: { 'location.fileId': { $type: 'string' } } });
// Google Drive copy job (driveDocuments.ts due): only documents waiting for a copy are in this index.
customerFileSchema.index({ tenantId: 1, 'driveSync.state': 1, 'driveSync.nextAttemptAt': 1 }, { partialFilterExpression: { 'driveSync.state': { $exists: true } } });
