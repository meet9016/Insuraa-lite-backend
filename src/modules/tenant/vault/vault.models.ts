/**
 * Customer document vault (Insuraa Customer app, Phase 4) — tenant business data.
 *
 * VaultDocument   a document in ONE customer's vault (ownerCustomerId), in one category, with its
 *                 versions. Binaries are never stored here: each version has an opaque storageKey
 *                 into the private CustomerDocumentStore (vault.storage.ts), never returned by the API.
 * DocumentGrant   access the OWNER gave to someone else: an agency member (userId), or the agency
 *                 team handling one claim-assistance request. Pinned to one version, view and/or
 *                 download, optional expiry. Checked on every access; revocable at once.
 * DocumentRequest an agency member asking the customer for a document. A request NEVER grants access:
 *                 only the customer's approval creates the grant.
 * DocumentActivity append-only access history (uploads, views, downloads, grants, revocations, requests).
 * Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export const VAULT_CATEGORIES = ['identity', 'address', 'health', 'motor', 'life', 'medical', 'financial', 'family', 'other'] as const;
export type VaultCategory = (typeof VAULT_CATEGORIES)[number];
export const VAULT_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export const SCAN_STATUSES = ['pending', 'clean', 'infected', 'error', 'skipped_dev', 'not_scanned'] as const;

export interface VaultActor {
  kind: 'customer' | 'staff' | 'system';
  id?: Types.ObjectId | null;
  name: string;
  role?: string | null;
}
const actorSchema = new Schema<VaultActor>(
  { kind: { type: String, enum: ['customer', 'staff', 'system'], required: true }, id: { type: Schema.Types.ObjectId, default: null }, name: { type: String, required: true, maxlength: 120 }, role: { type: String, default: null, maxlength: 40 } },
  { _id: false }
);

// ---------- VaultDocument ----------

export interface DocumentVersion {
  _id: Types.ObjectId;
  version: number;
  storageKey: string;
  originalName: string;
  mimeType: (typeof VAULT_MIME_TYPES)[number];
  sizeBytes: number;
  sha256: string;
  pages?: number | null;
  scanStatus: (typeof SCAN_STATUSES)[number];
  uploadedAt: Date;
  uploadedBy: VaultActor;
  removedAt?: Date | null;
}

export interface IVaultDocument {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  ownerCustomerId: Types.ObjectId;
  category: VaultCategory;
  name: string;
  nameKey: string;
  notes?: string | null;
  expiryDate?: Date | null;
  relatedPolicyId?: Types.ObjectId | null;
  versions: DocumentVersion[];
  currentVersion: number;
  status: 'active' | 'deleted';
  deletedAt?: Date | null;
  purgeAfter?: Date | null;
  createdBy: VaultActor;
  updatedBy: VaultActor;
  createdAt: Date;
  updatedAt: Date;
}

const versionSchema = new Schema<DocumentVersion>({
  version: { type: Number, required: true, min: 1 },
  storageKey: { type: String, required: true, maxlength: 200 },
  originalName: { type: String, required: true, maxlength: 160 },
  mimeType: { type: String, enum: VAULT_MIME_TYPES, required: true },
  sizeBytes: { type: Number, required: true, min: 1 },
  sha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  pages: { type: Number, default: null },
  scanStatus: { type: String, enum: SCAN_STATUSES, required: true },
  uploadedAt: { type: Date, required: true },
  uploadedBy: { type: actorSchema, required: true },
  removedAt: { type: Date, default: null },
});

export const vaultDocumentSchema = new Schema<IVaultDocument>(
  {
    ownerCustomerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    category: { type: String, enum: VAULT_CATEGORIES, required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    nameKey: { type: String, required: true, maxlength: 120 },
    notes: { type: String, trim: true, maxlength: 500, default: null },
    expiryDate: { type: Date, default: null },
    relatedPolicyId: { type: Schema.Types.ObjectId, default: null },
    versions: { type: [versionSchema], default: [] },
    currentVersion: { type: Number, default: 1 },
    status: { type: String, enum: ['active', 'deleted'], default: 'active' },
    deletedAt: { type: Date, default: null },
    purgeAfter: { type: Date, default: null },
    createdBy: { type: actorSchema, required: true },
    updatedBy: { type: actorSchema, required: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
vaultDocumentSchema.plugin(tenantScopePlugin);
vaultDocumentSchema.pre('validate', function () {
  this.nameKey = (this.name ?? '').normalize('NFC').toLowerCase().slice(0, 120);
});
vaultDocumentSchema.index({ tenantId: 1, ownerCustomerId: 1, status: 1, updatedAt: -1 });
vaultDocumentSchema.index({ tenantId: 1, ownerCustomerId: 1, category: 1, status: 1 });
vaultDocumentSchema.index({ tenantId: 1, status: 1, purgeAfter: 1 });

// ---------- DocumentGrant ----------

export type GrantGrantee = { kind: 'member'; userId: Types.ObjectId; name: string; role: string } | { kind: 'agency'; claimAssistanceId: Types.ObjectId; name: string; role: string };

export interface IDocumentGrant {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  documentId: Types.ObjectId;
  ownerCustomerId: Types.ObjectId;
  versionNo: number;
  grantee: { kind: 'member' | 'agency'; userId?: Types.ObjectId | null; claimAssistanceId?: Types.ObjectId | null; name: string; role: string };
  permissions: { view: boolean; download: boolean };
  purpose: 'share' | 'request' | 'claim_assistance';
  requestId?: Types.ObjectId | null;
  expiresAt?: Date | null;
  status: 'active' | 'revoked';
  grantedAt: Date;
  revokedAt?: Date | null;
  revokedBy?: VaultActor | null;
  createdAt: Date;
  updatedAt: Date;
}

export const documentGrantSchema = new Schema<IDocumentGrant>(
  {
    documentId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    ownerCustomerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    versionNo: { type: Number, required: true, immutable: true },
    grantee: {
      kind: { type: String, enum: ['member', 'agency'], required: true },
      userId: { type: Schema.Types.ObjectId, default: null },
      claimAssistanceId: { type: Schema.Types.ObjectId, default: null },
      name: { type: String, required: true, maxlength: 120 },
      role: { type: String, required: true, maxlength: 40 },
    },
    permissions: { view: { type: Boolean, default: true }, download: { type: Boolean, default: false } },
    purpose: { type: String, enum: ['share', 'request', 'claim_assistance'], required: true },
    requestId: { type: Schema.Types.ObjectId, default: null },
    expiresAt: { type: Date, default: null },
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    grantedAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: actorSchema, default: null },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
documentGrantSchema.plugin(tenantScopePlugin);
documentGrantSchema.index({ tenantId: 1, documentId: 1, status: 1 });
documentGrantSchema.index({ tenantId: 1, 'grantee.userId': 1, status: 1 });
documentGrantSchema.index({ tenantId: 1, 'grantee.claimAssistanceId': 1, status: 1 });
documentGrantSchema.index({ tenantId: 1, requestId: 1 }, { unique: true, partialFilterExpression: { requestId: { $type: 'objectId' } } });

// ---------- DocumentRequest ----------

export const DOCUMENT_REQUEST_STATUSES = ['Pending', 'Approved', 'Rejected', 'Fulfilled', 'Cancelled', 'Expired', 'Revoked'] as const;
export type DocumentRequestStatus = (typeof DOCUMENT_REQUEST_STATUSES)[number];

export interface IDocumentRequest {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  customerId: Types.ObjectId;
  requestedBy: { userId: Types.ObjectId; name: string; role: string };
  title: string;
  category: VaultCategory;
  reason: string;
  relatedPolicyId?: Types.ObjectId | null;
  requestedPermissions: { view: boolean; download: boolean };
  accessDays: number;
  expiresAt: Date;
  status: DocumentRequestStatus;
  response?: { documentId?: Types.ObjectId | null; versionNo?: number | null; grantId?: Types.ObjectId | null; permissions?: { view: boolean; download: boolean } | null; respondedAt?: Date | null; rejectReason?: string | null } | null;
  history: { at: Date; actor: VaultActor; to: DocumentRequestStatus; note?: string | null }[];
  createdAt: Date;
  updatedAt: Date;
}

export const documentRequestSchema = new Schema<IDocumentRequest>(
  {
    customerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    requestedBy: { userId: { type: Schema.Types.ObjectId, required: true }, name: { type: String, required: true, maxlength: 120 }, role: { type: String, required: true, maxlength: 40 } },
    title: { type: String, required: true, trim: true, maxlength: 80 },
    category: { type: String, enum: VAULT_CATEGORIES, required: true },
    reason: { type: String, required: true, trim: true, maxlength: 500 },
    relatedPolicyId: { type: Schema.Types.ObjectId, default: null },
    requestedPermissions: { view: { type: Boolean, default: true }, download: { type: Boolean, default: false } },
    accessDays: { type: Number, min: 1, max: 365, default: 30 },
    expiresAt: { type: Date, required: true },
    status: { type: String, enum: DOCUMENT_REQUEST_STATUSES, default: 'Pending' },
    response: {
      documentId: { type: Schema.Types.ObjectId, default: null },
      versionNo: { type: Number, default: null },
      grantId: { type: Schema.Types.ObjectId, default: null },
      permissions: { view: Boolean, download: Boolean },
      respondedAt: { type: Date, default: null },
      rejectReason: { type: String, maxlength: 300, default: null },
    },
    history: { type: [{ at: Date, actor: actorSchema, to: { type: String, enum: DOCUMENT_REQUEST_STATUSES }, note: { type: String, maxlength: 300, default: null }, _id: false }], default: [] },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
documentRequestSchema.plugin(tenantScopePlugin);
documentRequestSchema.index({ tenantId: 1, customerId: 1, status: 1, createdAt: -1 });
documentRequestSchema.index({ tenantId: 1, 'requestedBy.userId': 1, status: 1 });

// ---------- DocumentActivity (append-only) ----------

export const ACTIVITY_ACTIONS = ['uploaded', 'version_added', 'viewed', 'downloaded', 'renamed', 'updated', 'deleted', 'grant_created', 'grant_revoked', 'request_received', 'request_approved', 'request_rejected', 'request_cancelled', 'request_fulfilled', 'scan_failed', 'access_denied'] as const;

export interface IDocumentActivity {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  ownerCustomerId: Types.ObjectId;
  documentId?: Types.ObjectId | null;
  action: (typeof ACTIVITY_ACTIONS)[number];
  actor: VaultActor;
  versionNo?: number | null;
  grantId?: Types.ObjectId | null;
  requestId?: Types.ObjectId | null;
  at: Date;
}

export const documentActivitySchema = new Schema<IDocumentActivity>(
  {
    ownerCustomerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    documentId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    action: { type: String, enum: ACTIVITY_ACTIONS, required: true, immutable: true },
    actor: { type: actorSchema, required: true, immutable: true },
    versionNo: { type: Number, default: null, immutable: true },
    grantId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    requestId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    at: { type: Date, required: true, immutable: true },
  },
  { versionKey: false }
);
documentActivitySchema.plugin(tenantScopePlugin);
// Append-only: request code can't change or delete access history.
const appendOnly = function () {
  throw new Error('Document activity is append-only.');
};
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete'] as const) documentActivitySchema.pre(op, appendOnly);
documentActivitySchema.index({ tenantId: 1, ownerCustomerId: 1, at: -1 });
documentActivitySchema.index({ tenantId: 1, documentId: 1, at: -1 });
