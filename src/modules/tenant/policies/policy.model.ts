/**
 * Policy schema (tenant business data): an insurance policy a customer holds, recorded by the
 * organization (an agency/broker). Policy numbers are unique within the organization.
 *
 * Amounts are integers in paise. Status changes go through policy.service.ts, which checks the
 * allowed transitions and required fields; the stored `status` is never trusted on its own:
 * policy.service.ts reports an Active policy past its end date as Expired. Every change is
 * appended to `history` (who, when, what). Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export const POLICY_TYPES = ['Health', 'Life', 'Motor', 'Home', 'Travel', 'Commercial', 'Other'] as const;
export const POLICY_STATUSES = ['Draft', 'Active', 'Lapsed', 'Cancelled', 'Expired'] as const;
export const PREMIUM_FREQUENCIES = ['Monthly', 'Quarterly', 'HalfYearly', 'Yearly', 'Single'] as const;
export type PolicyStatus = (typeof POLICY_STATUSES)[number];

export interface HistoryEntry {
  at: Date;
  by: Types.ObjectId;
  action: string;
  from?: string | null;
  to?: string | null;
}

export interface IPolicy {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  policyNumber: string;
  customerId: Types.ObjectId;
  type: (typeof POLICY_TYPES)[number];
  insurer: string;
  planName?: string;
  sumInsuredPaise: number;
  premiumPaise: number;
  premiumFrequency: (typeof PREMIUM_FREQUENCIES)[number];
  startDate: Date;
  endDate: Date;
  status: PolicyStatus;
  notes?: string;
  createdBy: Types.ObjectId;
  updatedBy: Types.ObjectId;
  history: HistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

export const historyEntrySchema = new Schema<HistoryEntry>(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, required: true, maxlength: 40 },
    from: { type: String, default: null },
    to: { type: String, default: null },
  },
  { _id: false }
);

export const policySchema = new Schema<IPolicy>(
  {
    policyNumber: { type: String, required: true, trim: true, uppercase: true, maxlength: 50, immutable: true },
    customerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    type: { type: String, enum: POLICY_TYPES, required: true },
    insurer: { type: String, required: true, trim: true, maxlength: 120 },
    planName: { type: String, trim: true, maxlength: 120 },
    sumInsuredPaise: { type: Number, required: true, min: 0 },
    premiumPaise: { type: Number, required: true, min: 0 },
    premiumFrequency: { type: String, enum: PREMIUM_FREQUENCIES, default: 'Yearly' },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    status: { type: String, enum: POLICY_STATUSES, default: 'Draft' },
    notes: { type: String, trim: true, maxlength: 2000 },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
    history: { type: [historyEntrySchema], default: [] },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

policySchema.plugin(tenantScopePlugin);
policySchema.index({ tenantId: 1, policyNumber: 1 }, { unique: true });
policySchema.index({ tenantId: 1, customerId: 1, createdAt: -1 });
policySchema.index({ tenantId: 1, status: 1, endDate: 1 });
