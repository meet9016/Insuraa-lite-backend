/**
 * RenewalRecord schema (tenant business data): how the work on ONE renewal of a policy is going.
 *
 * A renewal is a policy and the end date it falls due on (cycleEnd). No record = nobody has worked on
 * it yet; what the app shows then follows from the date alone (renewal.rules.ts). Because the record
 * belongs to the cycle, correcting the policy's dates for the next year keeps last year's outcome.
 * The policy's own status is never changed from here. Registered per tenant connection.
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

/** The stages a person sets. Upcoming and Expired are worked out from the date (renewal.rules.ts). */
export const RENEWAL_STAGES = ['Contact Pending', 'Contacted', 'Follow-up Required', 'Quote Shared', 'Awaiting Customer', 'Renewed', 'Lost'] as const;
export type RenewalStage = (typeof RENEWAL_STAGES)[number];

export interface RenewalChange {
  at: Date;
  by: Types.ObjectId;
  from?: RenewalStage | null;
  to: RenewalStage;
  remark?: string | null;
}

export interface IRenewalRecord {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  policyId: Types.ObjectId;
  cycleEnd: Date;
  stage: RenewalStage;
  /** The premium quoted for the next term (Renewed: the premium it was renewed at). */
  renewalPremiumPaise?: number | null;
  lostReason?: string | null;
  /** The policy that replaced this one, when it was renewed as a new policy. */
  renewedPolicyId?: Types.ObjectId | null;
  remark?: string | null;
  updatedBy: Types.ObjectId;
  history: RenewalChange[];
  createdAt: Date;
  updatedAt: Date;
}

const changeSchema = new Schema<RenewalChange>(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, required: true },
    from: { type: String, default: null },
    to: { type: String, required: true },
    remark: { type: String, maxlength: 1000, default: null },
  },
  { _id: false }
);

export const renewalRecordSchema = new Schema<IRenewalRecord>(
  {
    policyId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    cycleEnd: { type: Date, required: true, immutable: true },
    stage: { type: String, enum: RENEWAL_STAGES, required: true },
    renewalPremiumPaise: { type: Number, min: 0, default: null },
    lostReason: { type: String, trim: true, maxlength: 300, default: null },
    renewedPolicyId: { type: Schema.Types.ObjectId, default: null },
    remark: { type: String, trim: true, maxlength: 1000, default: null },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
    history: { type: [changeSchema], default: [] },
  },
  { timestamps: true, optimisticConcurrency: true, toJSON: { versionKey: false } }
);

renewalRecordSchema.plugin(tenantScopePlugin);
renewalRecordSchema.index({ tenantId: 1, policyId: 1, cycleEnd: 1 }, { unique: true });
renewalRecordSchema.index({ tenantId: 1, cycleEnd: 1 });
