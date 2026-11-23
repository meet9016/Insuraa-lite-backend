/**
 * Policy credit debit and refund for extraction jobs (one credit = one policy PDF read by the AI).
 * The balances are changed only by policyCredits.service.ts (the company's pool, and the agent's
 * allocation when an agent uploads); the ledger (aiCreditLedger.model.ts) records every movement.
 *
 * - debitForNewJob(): inside the caller's transaction (the one that creates the job): takes 1 credit
 *   atomically (never beyond the plan or the agent's allocation) and writes the ledger debit + audit entry.
 * - refundJob(): its own transaction: the ledger refund row (unique per job), the credit back to
 *   whoever paid (the job's credit.membershipId) and the job's refundedAt, together. A second call
 *   for the same job changes nothing.
 *   A settled job (its result is safely stored as a draft) is never refunded.
 * Refund rules (who gets one) are decided by the worker/service (see errors.ts).
 */
import { ClientSession, Types } from 'mongoose';
import { withTransaction } from '../../../core/db/transaction.js';
import * as AuditService from '../audit/audit.service.js';
import * as PolicyCredits from './policyCredits.service.js';
import { CreditPayer } from './policyCredits.service.js';
import { AiCreditLedger } from './aiCreditLedger.model.js';
import { ExtractionJob } from './extractionJob.model.js';

const membershipOf = (payer: CreditPayer) => (payer.kind === 'agent' ? payer.membershipId : null);

export const debitForNewJob = async (input: { tenantId: Types.ObjectId; userId: Types.ObjectId; jobId: Types.ObjectId; payer: CreditPayer }, session: ClientSession) => {
  await PolicyCredits.consume(input.tenantId, input.payer, session);
  const membershipId = membershipOf(input.payer);
  await AiCreditLedger.create([{ tenantId: input.tenantId, jobId: input.jobId, userId: input.userId, membershipId, kind: 'debit', amount: 1, reason: 'POLICY_EXTRACTION' }], { session });
  await AuditService.record({ actor: { kind: 'user', id: input.userId.toString() }, action: 'aicredit.debited', resourceType: 'ExtractionJob', resourceId: input.jobId.toString(), metadata: { tenantId: input.tenantId.toString(), amount: 1, agentMembershipId: membershipId?.toString() ?? null } }, session);
};

/** Gives the job's credit back once, to whoever paid. Returns true when this call refunded it. */
export const refundJob = async (jobId: Types.ObjectId, reason: string): Promise<boolean> => {
  try {
    return await withTransaction(async (session) => {
      const job = await ExtractionJob.findById(jobId).select('tenantId createdBy credit').session(session).lean();
      if (!job?.credit?.chargedAt || job.credit.refundedAt || job.credit.settledAt) return false;
      const debited = await AiCreditLedger.exists({ jobId, kind: 'debit' }).session(session);
      if (!debited) return false;
      const membershipId = job.credit.membershipId ?? null;
      await AiCreditLedger.create([{ tenantId: job.tenantId, jobId, userId: job.createdBy, membershipId, kind: 'refund', amount: 1, reason }], { session });
      await PolicyCredits.release(job.tenantId, membershipId ? { kind: 'agent', membershipId } : { kind: 'company' }, session);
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
