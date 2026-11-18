/**
 * AI credit movements (platform collection `aicreditledger`): one row per debit and per refund.
 *
 * A unique index on (jobId, kind) means each extraction job can be charged AT MOST once and refunded
 * AT MOST once, whatever retries, double submissions or concurrent sweeps happen. The balance itself
 * stays in tenant.entitlements.aiCredits (and the agent's Membership.policyCredits; policyCredits.service.ts); rows here are written in the same
 * transaction as the balance change, so the two can't disagree. Kept for audit (no TTL).
 */
import { Model, Schema, Types, model } from 'mongoose';

export const CREDIT_KINDS = ['debit', 'refund'] as const;

export interface IAiCreditLedger {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  jobId: Types.ObjectId;
  userId: Types.ObjectId | null;
  /** The agent whose allocation paid (null: the company's pool). */
  membershipId?: Types.ObjectId | null;
  kind: (typeof CREDIT_KINDS)[number];
  amount: number;
  reason: string;
  createdAt: Date;
}

const aiCreditLedgerSchema = new Schema<IAiCreditLedger>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, immutable: true },
    jobId: { type: Schema.Types.ObjectId, ref: 'ExtractionJob', required: true, immutable: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null, immutable: true },
    membershipId: { type: Schema.Types.ObjectId, ref: 'Membership', default: null, immutable: true },
    kind: { type: String, enum: CREDIT_KINDS, required: true, immutable: true },
    amount: { type: Number, required: true, min: 1, immutable: true },
    reason: { type: String, required: true, maxlength: 64, match: /^[A-Z][A-Z0-9_]{1,63}$/, immutable: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, collection: 'aicreditledger' }
);

aiCreditLedgerSchema.index({ jobId: 1, kind: 1 }, { unique: true });
aiCreditLedgerSchema.index({ tenantId: 1, createdAt: -1 });

export const AiCreditLedger: Model<IAiCreditLedger> = model<IAiCreditLedger>('AiCreditLedger', aiCreditLedgerSchema);
