/**
 * AI credit debit and refund for extraction jobs, using the existing EntitlementService balance
 * (tenant.entitlements.aiCredits) plus the ledger (aiCreditLedger.model.ts).
 *
 * - debitForNewJob(): inside the caller's transaction (the one that creates the job): takes 1 credit
 *   atomically (never below zero: AI_CREDITS_EXHAUSTED) and writes the ledger debit + audit entry.
 * - refundJob(): its own transaction: the ledger refund row (unique per job), the credit back and the
 *   job's refundedAt, together. A second call for the same job changes nothing.
 * Refund rules (who gets one) are decided by the worker/service (see REFUNDABLE in errors.ts).
 */
import { ClientSession, Types } from 'mongoose';
import { withTransaction } from '../../../core/db/transaction.js';
import * as AuditService from '../audit/audit.service.js';
import * as EntitlementService from '../tenants/entitlements.service.js';
import { AiCreditLedger } from './aiCreditLedger.model.js';
import { ExtractionJob } from './extractionJob.model.js';

export const debitForNewJob = async (input: { tenantId: Types.ObjectId; userId: Types.ObjectId; jobId: Types.ObjectId }, session: ClientSession) => {
  await EntitlementService.consume(input.tenantId, 'aiCredits', 1, session);
  await AiCreditLedger.create([{ tenantId: input.tenantId, jobId: input.jobId, userId: input.userId, kind: 'debit', amount: 1, reason: 'POLICY_EXTRACTION' }], { session });
  await AuditService.record({ actor: { kind: 'user', id: input.userId.toString() }, action: 'aicredit.debited', resourceType: 'ExtractionJob', resourceId: input.jobId.toString(), metadata: { tenantId: input.tenantId.toString(), amount: 1 } }, session);
};

/** Gives the job's credit back once. Returns true when this call refunded it. */
export const refundJob = async (jobId: Types.ObjectId, reason: string): Promise<boolean> => {
  try {
    return await withTransaction(async (session) => {
      const job = await ExtractionJob.findById(jobId).select('tenantId createdBy credit').session(session).lean();
      if (!job?.credit?.chargedAt || job.credit.refundedAt) return false;
      const debited = await AiCreditLedger.exists({ jobId, kind: 'debit' }).session(session);
      if (!debited) return false;
      await AiCreditLedger.create([{ tenantId: job.tenantId, jobId, userId: job.createdBy, kind: 'refund', amount: 1, reason }], { session });
      await EntitlementService.release(job.tenantId, 'aiCredits', 1, session);
      await ExtractionJob.updateOne({ _id: jobId }, { $set: { 'credit.refundedAt': new Date() } }, { session });
      await AuditService.record({ actor: { kind: 'worker', id: 'extraction' }, action: 'aicredit.refunded', resourceType: 'ExtractionJob', resourceId: jobId.toString(), metadata: { tenantId: job.tenantId.toString(), amount: 1, reason } }, session);
      return true;
    });
  } catch (error) {
    // The unique (jobId, kind) index: a concurrent refund already happened.
    if ((error as { code?: number }).code === 11000) return false;
    throw error;
  }
};
