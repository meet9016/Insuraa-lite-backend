/**
 * PremiumReceipt schema (tenant business data): premium a customer paid for one due date of a policy.
 *
 * dueDate is a date of the policy's premium schedule (renewals/renewal.rules.ts premiumSchedule).
 * A receipt is never edited or deleted: a wrong one is voided with a reason and stays in the history.
 * requestId comes from the form, so a double click or a retry cannot record the same payment twice.
 * Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export const RECEIPT_MODES = ['Cash', 'Cheque', 'UPI', 'Bank transfer', 'Card', 'Online', 'ECS', 'Other'] as const;

export interface IPremiumReceipt {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  policyId: Types.ObjectId;
  dueDate: Date;
  amountPaise: number;
  paidOn: Date;
  mode: (typeof RECEIPT_MODES)[number];
  reference?: string | null;
  note?: string | null;
  requestId: string;
  createdBy: Types.ObjectId;
  voidedAt?: Date | null;
  voidedBy?: Types.ObjectId | null;
  voidReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const fixed = { required: true, immutable: true } as const;

export const premiumReceiptSchema = new Schema<IPremiumReceipt>(
  {
    policyId: { type: Schema.Types.ObjectId, ...fixed },
    dueDate: { type: Date, ...fixed },
    amountPaise: { type: Number, min: 1, ...fixed, validate: Number.isSafeInteger },
    paidOn: { type: Date, ...fixed },
    mode: { type: String, enum: RECEIPT_MODES, ...fixed },
    reference: { type: String, trim: true, maxlength: 80, default: null, immutable: true },
    note: { type: String, trim: true, maxlength: 500, default: null, immutable: true },
    requestId: { type: String, ...fixed, maxlength: 64 },
    createdBy: { type: Schema.Types.ObjectId, ...fixed },
    voidedAt: { type: Date, default: null },
    voidedBy: { type: Schema.Types.ObjectId, default: null },
    voidReason: { type: String, trim: true, maxlength: 300, default: null },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

premiumReceiptSchema.plugin(tenantScopePlugin);
premiumReceiptSchema.index({ tenantId: 1, requestId: 1 }, { unique: true });
premiumReceiptSchema.index({ tenantId: 1, policyId: 1, dueDate: 1 });
premiumReceiptSchema.index({ tenantId: 1, paidOn: 1 });
