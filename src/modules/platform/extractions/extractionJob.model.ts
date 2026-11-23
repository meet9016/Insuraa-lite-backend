/**
 * One AI policy-extraction job (platform collection `extractionjobs`): a single uploaded PDF, read
 * page-limited (first PDF_MAX_PAGES = 12 pages) and turned into structured policy fields.
 *
 * - The PDF itself is NEVER stored here (or anywhere in MongoDB): only a reference to a temporary
 *   file on the disk of the instance that received the upload (`storage.nodeId`), plus its SHA-256.
 *   Only that instance's worker claims the job (extraction.worker.ts).
 * - Only the user who created the job can read it (`createdBy`), within its company (`tenantId`).
 * - A successful result is saved as a draft in the AGENCY'S OWN database (ExtractionDraft) and its
 *   PDF in the agency's document store (storage.reviewDocumentId) BEFORE the job is COMPLETED. It has
 *   no expiry: it stays until a policy is saved from it or the user deletes it. Failed, cancelled and
 *   saved jobs stay listed for 30 days (`purgeAt`, TTL index). Older jobs may still carry
 *   `resultExpiresAt` and `result` from before drafts existed; those rules still apply to them.
 * - One AI credit per job (aiCreditLedger.model.ts): reserved when the job is created, settled when
 *   the draft is safely stored (credit.settledAt), given back otherwise (credit.refundDue/refundedAt).
 * - A retry of a failed reading is a new job (retryOf / retriedBy), so the ledger's one debit and
 *   one refund per job always hold.
 * - The insurance type is NOT chosen by the user: the AI detects it from the document
 *   (`insuranceType`, null until read or when it can't be told).
 */
import { Model, Schema, Types, model } from 'mongoose';
import { INSURANCE_TYPES, InsuranceType } from './ai/prompts.js';

export const EXTRACTION_STATUSES = ['QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED'] as const;
export const EXTRACTION_STAGES = ['QUEUED', 'CHECKING_PDF', 'LIMITING_PAGES', 'READING_TEXT', 'AI_READING', 'VALIDATING', 'SAVING_DRAFT', 'DONE'] as const;
export const REVIEW_STATUSES = ['PENDING', 'IN_PROGRESS', 'SAVED'] as const;
export const FILE_STATES = ['ORIGINAL', 'LIMITED', 'DELETED'] as const;
export const ACTIVE_EXTRACTION_STATUSES: readonly ExtractionStatus[] = ['QUEUED', 'PROCESSING'];

export type ExtractionStatus = (typeof EXTRACTION_STATUSES)[number];
export type ExtractionStage = (typeof EXTRACTION_STAGES)[number];

export interface ExtractionResult {
  /** The policy-form fields of the detected type (prompts.ts); missing values are null. */
  ai_data: Record<string, unknown>;
  /** Page each field was found on (1-based, as reported by the AI; approximate). */
  sourcePages: Record<string, number> | null;
  missingFields: string[];
  warnings: string[];
  /** The document's own wording of fields that were normalised or refused. */
  originals?: Record<string, string>;
  /** Short per-field notes for the form (why a value needs review). */
  notes?: Record<string, string>;
}

export interface IExtractionJob {
  _id: Types.ObjectId;
  environment: string;
  tenantId: Types.ObjectId;
  createdBy: Types.ObjectId;
  idempotencyKey: string;
  status: ExtractionStatus;
  stage: ExtractionStage;
  /** Detected from the document by the AI. */
  insuranceType: InsuranceType | null;
  file: { name: string; sizeBytes: number; sha256: string };
  storage: {
    nodeId: string;
    originalKey: string | null;
    limitedKey: string | null;
    limitedSha256: string | null;
    /** The full uploaded PDF, kept (never sent to the AI) until the policy is saved or the result expires. */
    documentKey?: string | null;
    /** The PDF in the agency's document store while the draft is reviewed (it becomes the policy's document). */
    reviewDocumentId?: string | null;
    state: (typeof FILE_STATES)[number];
  };
  /** The policy created from this extraction (set only after the policy was saved). */
  savedPolicyId?: Types.ObjectId | null;
  reviewStatus?: (typeof REVIEW_STATUSES)[number];
  /** The failed job this one retries, and the job that retried this one. */
  retryOf?: Types.ObjectId | null;
  retriedBy?: Types.ObjectId | null;
  /** Held while a policy is being saved from this job (stops a double save). */
  saveLock?: { owner: string | null; expiresAt: Date | null };
  pages: { original: number | null; processed: number | null };
  method: 'text' | 'ai-vision' | null;
  attempts: number;
  maxAttempts: number;
  lease: { owner: string | null; expiresAt: Date | null };
  cancelRequestedAt: Date | null;
  deadlineAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  result: ExtractionResult | null;
  error: { code: string; message: string } | null;
  /** membershipId: the agent whose allocation paid (null: the company's pool). */
  credit: { chargedAt: Date | null; refundedAt: Date | null; settledAt?: Date | null; refundDue?: boolean; membershipId?: Types.ObjectId | null };
  resultExpiresAt: Date | null;
  purgeAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const extractionJobSchema = new Schema<IExtractionJob>(
  {
    environment: { type: String, required: true },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, immutable: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    idempotencyKey: { type: String, required: true, immutable: true, match: /^[A-Za-z0-9_-]{8,100}$/ },
    status: { type: String, enum: EXTRACTION_STATUSES, default: 'QUEUED' },
    stage: { type: String, enum: EXTRACTION_STAGES, default: 'QUEUED' },
    insuranceType: { type: String, enum: [...INSURANCE_TYPES, null], default: null },
    file: {
      name: { type: String, required: true, maxlength: 200 },
      sizeBytes: { type: Number, required: true, min: 0 },
      sha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
    },
    storage: {
      nodeId: { type: String, required: true },
      originalKey: { type: String, default: null },
      limitedKey: { type: String, default: null },
      limitedSha256: { type: String, default: null },
      documentKey: { type: String, default: null },
      reviewDocumentId: { type: String, default: null },
      state: { type: String, enum: FILE_STATES, default: 'ORIGINAL' },
    },
    savedPolicyId: { type: Schema.Types.ObjectId, default: null },
    reviewStatus: { type: String, enum: REVIEW_STATUSES, default: 'PENDING' },
    retryOf: { type: Schema.Types.ObjectId, default: null },
    retriedBy: { type: Schema.Types.ObjectId, default: null },
    saveLock: { owner: { type: String, default: null }, expiresAt: { type: Date, default: null } },
    pages: { original: { type: Number, default: null }, processed: { type: Number, default: null } },
    method: { type: String, enum: ['text', 'ai-vision', null], default: null },
    attempts: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 2, min: 1 },
    lease: { owner: { type: String, default: null }, expiresAt: { type: Date, default: null } },
    cancelRequestedAt: { type: Date, default: null },
    deadlineAt: { type: Date, required: true },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    result: { type: Schema.Types.Mixed, default: null },
    error: { type: new Schema({ code: String, message: String }, { _id: false }), default: null },
    credit: { chargedAt: { type: Date, default: null }, refundedAt: { type: Date, default: null }, settledAt: { type: Date, default: null }, refundDue: { type: Boolean, default: false }, membershipId: { type: Schema.Types.ObjectId, default: null } },
    resultExpiresAt: { type: Date, default: null },
    purgeAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

// One job per (company, user, idempotency key): a resubmitted upload returns the same job, no new charge.
extractionJobSchema.index({ tenantId: 1, createdBy: 1, idempotencyKey: 1 }, { unique: true });
// Worker: due jobs of THIS instance.
extractionJobSchema.index({ environment: 1, 'storage.nodeId': 1, status: 1, 'lease.expiresAt': 1 });
// The user's list of readings, newest first.
extractionJobSchema.index({ tenantId: 1, createdBy: 1, createdAt: -1 });
// Sweep: jobs past their deadline.
extractionJobSchema.index({ status: 1, deadlineAt: 1 });
// Removed by MongoDB some time after purgeAt (the API never shows a result after resultExpiresAt).
extractionJobSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const ExtractionJob: Model<IExtractionJob> = model<IExtractionJob>('ExtractionJob', extractionJobSchema);
