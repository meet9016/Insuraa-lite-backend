/**
 * ExtractionDraft (tenant business data): what the AI read from one uploaded policy PDF, and the
 * user's corrections, until the user confirms the policy.
 *
 * It lives in the agency's own database (registered per connection, core/db/tenantModels.ts), while
 * the job that tracks processing and credits stays on the platform (extractionJob.model.ts). A draft
 * has no expiry: it stays until the policy is saved from it or the user deletes it. It is not a
 * policy and never appears in policy lists or reports.
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';
import type { ExtractionResult } from '../../platform/extractions/extractionJob.model.js';

export interface IExtractionDraft {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  jobId: Types.ObjectId;
  createdBy: Types.ObjectId;
  insuranceType: string | null;
  result: ExtractionResult;
  /** The review form as the user last left it (null until they change something). */
  reviewValues: Record<string, unknown> | null;
  reviewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const extractionDraftSchema = new Schema<IExtractionDraft>(
  {
    jobId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    insuranceType: { type: String, default: null },
    result: { type: Schema.Types.Mixed, required: true },
    reviewValues: { type: Schema.Types.Mixed, default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

extractionDraftSchema.plugin(tenantScopePlugin);
extractionDraftSchema.index({ tenantId: 1, jobId: 1 }, { unique: true });
