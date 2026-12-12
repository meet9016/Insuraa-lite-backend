/**
 * Commission money movements (tenant business data, registered per connection in tenantModels.ts).
 *
 * CommissionPayment: one real transaction.
 *   incoming  insurer -> agency (a receipt)     outgoing  agency -> agent (a payout)
 * It is never edited or deleted: a mistake is corrected by reversing it (state 'Reversed').
 *
 * CommissionAllocation: how much of one payment settles one policy's commission. One payment can
 * cover many policies and one policy can be paid by many payments. A reversed allocation stays as
 * history. `batchKey` + commission is unique, so a repeated request can't allocate twice.
 *
 * Money is integer paise.
 */
import { Schema, Types } from 'mongoose';
import { DriveSync, driveSyncSchema, locationSchema } from '../../platform/storage/googleDrive/storageSchemas.js';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';
import { historyEntrySchema, HistoryEntry } from '../policies/policy.model.js';

export const PAYMENT_DIRECTIONS = ['incoming', 'outgoing'] as const;
export type PaymentDirection = (typeof PAYMENT_DIRECTIONS)[number];
export const PAYMENT_MODES = ['NEFT', 'RTGS', 'IMPS', 'UPI', 'Cheque', 'Cash', 'Other'] as const;
export const RECORD_STATES = ['Active', 'Reversed'] as const;

export interface ICommissionPayment {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  direction: PaymentDirection;
  /** Insuraa's own reference, e.g. RCV-20261123-4F2A. */
  reference: string;
  idempotencyKey: string;
  insuranceCompanyId?: Types.ObjectId | null;
  insurerName?: string | null;
  agentId?: Types.ObjectId | null;
  amountPaise: number;
  allocatedPaise: number;
  paymentDate: Date;
  mode: (typeof PAYMENT_MODES)[number];
  transactionRef?: string | null;
  bankRef?: string | null;
  notes?: string | null;
  attachment?: { documentId: string; fileName: string; sizeBytes: number; location?: { provider: 'local' | 'google_drive'; accountId?: Types.ObjectId | null; fileId?: string | null; folderId?: string | null; md5?: string | null; missingSince?: Date | null; missingReason?: 'trashed' | 'deleted' | 'changed' | null } | null; driveSync?: DriveSync | null } | null;
  state: (typeof RECORD_STATES)[number];
  reversedAt?: Date | null;
  reversedBy?: Types.ObjectId | null;
  reversalReason?: string | null;
  createdBy: Types.ObjectId;
  history: HistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

export interface ICommissionAllocation {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  paymentId: Types.ObjectId;
  commissionId: Types.ObjectId;
  policyId: Types.ObjectId;
  policyNumber: string;
  direction: PaymentDirection;
  beneficiaryAgentId?: Types.ObjectId | null;
  amountPaise: number;
  batchKey: string;
  notes?: string | null;
  state: (typeof RECORD_STATES)[number];
  reversedAt?: Date | null;
  reversedBy?: Types.ObjectId | null;
  reversalReason?: string | null;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const positivePaise = { type: Number, required: true, min: 1, validate: Number.isInteger };

export const commissionPaymentSchema = new Schema<ICommissionPayment>(
  {
    direction: { type: String, enum: PAYMENT_DIRECTIONS, required: true, immutable: true },
    reference: { type: String, required: true, immutable: true, maxlength: 40 },
    idempotencyKey: { type: String, required: true, immutable: true, maxlength: 100 },
    insuranceCompanyId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    insurerName: { type: String, trim: true, maxlength: 120, default: null },
    agentId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    amountPaise: { ...positivePaise, immutable: true },
    allocatedPaise: { type: Number, default: 0, min: 0 },
    paymentDate: { type: Date, required: true, immutable: true },
    mode: { type: String, enum: PAYMENT_MODES, required: true },
    transactionRef: { type: String, trim: true, maxlength: 120, default: null },
    bankRef: { type: String, trim: true, maxlength: 120, default: null },
    notes: { type: String, trim: true, maxlength: 1000, default: null },
    // location / driveSync: see platform/storage (absent = the server's document store).
    attachment: { type: new Schema({ documentId: String, fileName: String, sizeBytes: Number, location: { type: locationSchema, default: undefined }, driveSync: { type: driveSyncSchema, default: undefined } }, { _id: false }), default: null },
    state: { type: String, enum: RECORD_STATES, default: 'Active' },
    reversedAt: { type: Date, default: null },
    reversedBy: { type: Schema.Types.ObjectId, default: null },
    reversalReason: { type: String, trim: true, maxlength: 500, default: null },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    history: { type: [historyEntrySchema], default: [] },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
commissionPaymentSchema.plugin(tenantScopePlugin);
commissionPaymentSchema.index({ tenantId: 1, reference: 1 }, { unique: true });
commissionPaymentSchema.index({ tenantId: 1, idempotencyKey: 1 }, { unique: true });
commissionPaymentSchema.index({ tenantId: 1, direction: 1, paymentDate: -1 });
commissionPaymentSchema.index({ tenantId: 1, agentId: 1, paymentDate: -1 });
// Google Drive copy job: payment proofs waiting for a copy.
// The Drive change feed finds a document by its Drive file id (platform/storage/driveChanges.ts).
commissionPaymentSchema.index({ tenantId: 1, 'attachment.location.fileId': 1 }, { partialFilterExpression: { 'attachment.location.fileId': { $type: 'string' } } });
commissionPaymentSchema.index({ tenantId: 1, 'attachment.driveSync.state': 1 }, { partialFilterExpression: { 'attachment.driveSync.state': { $exists: true } } });

export const commissionAllocationSchema = new Schema<ICommissionAllocation>(
  {
    paymentId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    commissionId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    policyId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    policyNumber: { type: String, required: true, immutable: true },
    direction: { type: String, enum: PAYMENT_DIRECTIONS, required: true, immutable: true },
    beneficiaryAgentId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    amountPaise: { ...positivePaise, immutable: true },
    batchKey: { type: String, required: true, immutable: true, maxlength: 120 },
    notes: { type: String, trim: true, maxlength: 500, default: null },
    state: { type: String, enum: RECORD_STATES, default: 'Active' },
    reversedAt: { type: Date, default: null },
    reversedBy: { type: Schema.Types.ObjectId, default: null },
    reversalReason: { type: String, trim: true, maxlength: 500, default: null },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
commissionAllocationSchema.plugin(tenantScopePlugin);
commissionAllocationSchema.index({ tenantId: 1, batchKey: 1, commissionId: 1 }, { unique: true });
commissionAllocationSchema.index({ tenantId: 1, paymentId: 1, createdAt: 1 });
commissionAllocationSchema.index({ tenantId: 1, commissionId: 1, createdAt: 1 });
