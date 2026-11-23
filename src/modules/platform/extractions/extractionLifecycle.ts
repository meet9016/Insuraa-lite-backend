/**
 * The lifecycle people see for one uploaded policy, worked out from the job's stored fields:
 *
 *   queued -> processing -> review_ready -> review_in_progress -> completed
 *   queued / processing -> failed or cancelled
 *
 * `completed` means a real policy was saved from the draft. completed, failed and cancelled are
 * final: a retry of a failed reading is a NEW job, so a job never goes back to processing.
 */
import { ApiError } from '../../../core/http/apiError.js';
import type { IExtractionJob } from './extractionJob.model.js';

export const EXTRACTION_LIFECYCLE = ['queued', 'processing', 'review_ready', 'review_in_progress', 'completed', 'failed', 'cancelled'] as const;
export type ExtractionLifecycle = (typeof EXTRACTION_LIFECYCLE)[number];

const NEXT: Record<ExtractionLifecycle, readonly ExtractionLifecycle[]> = {
  queued: ['processing', 'failed', 'cancelled'],
  processing: ['review_ready', 'failed', 'cancelled'],
  review_ready: ['review_in_progress', 'completed'],
  review_in_progress: ['review_in_progress', 'completed'],
  completed: [],
  failed: [],
  cancelled: [],
};

export const canMove = (from: ExtractionLifecycle, to: ExtractionLifecycle) => NEXT[from].includes(to);

export const assertCanMove = (from: ExtractionLifecycle, to: ExtractionLifecycle): void => {
  if (!canMove(from, to)) throw ApiError.conflict('This policy reading cannot do that in its current state.', 'INVALID_EXTRACTION_TRANSITION');
};

export const lifecycleOf = (job: Pick<IExtractionJob, 'status' | 'savedPolicyId' | 'reviewStatus'>): ExtractionLifecycle => {
  if (job.status === 'QUEUED') return 'queued';
  if (job.status === 'PROCESSING') return 'processing';
  if (job.status === 'FAILED') return 'failed';
  if (job.status === 'CANCELLED') return 'cancelled';
  if (job.savedPolicyId) return 'completed';
  return job.reviewStatus === 'IN_PROGRESS' ? 'review_in_progress' : 'review_ready';
};
