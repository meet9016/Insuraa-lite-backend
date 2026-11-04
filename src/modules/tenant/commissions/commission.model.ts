/**
 * Commission schema (tenant business data): the commission earned on one policy and what is paid
 * out after TDS. Money is integer paise and percentages are integer basis points (1% = 100), so
 * nothing is stored as a floating-point amount (commission.calc.ts does the arithmetic).
 *
 * Stored with every record, so it can always be explained later: the premium basis (Net / Gross /
 * OD) and the premium amount used, the calculation method (Percentage of that premium, or a Fixed
 * amount), the rate, the TDS rate, and the results (commission, TDS, payout).
 * Snapshot at creation: the policy's agent, product, insurer and number (the policy can change later).
 *
 * status: Pending -> Approved -> Paid; Pending or Approved -> Cancelled; Approved -> Pending (sent
 * back). Only a Pending record can be edited; Paid and Cancelled are final. Calculating never pays
 * anything: Paid is set by someone with commissions.approve. `isOpen` (true unless Cancelled)
 * allows only one open commission per policy (a double submit can't create a second one).
 * Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';
import { historyEntrySchema, HistoryEntry, POLICY_TYPES } from '../policies/policy.model.js';

export const PREMIUM_BASES = ['Net', 'Gross', 'OD'] as const;
export const CALCULATION_METHODS = ['Percentage', 'Fixed'] as const;
export const COMMISSION_STATUSES = ['Pending', 'Approved', 'Paid', 'Cancelled'] as const;
export type CommissionStatus = (typeof COMMISSION_STATUSES)[number];

export interface ICommission {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  policyId: Types.ObjectId;
  policyNumber: string;
  agentId?: Types.ObjectId | null;
  product: (typeof POLICY_TYPES)[number];
  insurer: string;
  insuranceCompanyId?: Types.ObjectId | null;
  premiumBasis: (typeof PREMIUM_BASES)[number];
  premiumPaise: number;
  calculation: (typeof CALCULATION_METHODS)[number];
  rateBp?: number | null;
  fixedPaise?: number | null;
  commissionPaise: number;
  tdsBp: number;
  tdsPaise: number;
  payoutPaise: number;
  status: CommissionStatus;
  isOpen: boolean;
  notes?: string | null;
  approvedAt?: Date | null;
  approvedBy?: Types.ObjectId | null;
  paidAt?: Date | null;
  paidBy?: Types.ObjectId | null;
  paymentReference?: string | null;
  cancelledAt?: Date | null;
  cancelledBy?: Types.ObjectId | null;
  cancelReason?: string | null;
  createdBy: Types.ObjectId;
  updatedBy: Types.ObjectId;
  history: HistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const paise = { type: Number, required: true, min: 0, validate: Number.isInteger };
const bp = { type: Number, min: 0, max: 10_000, validate: (v: number | null) => v === null || Number.isInteger(v) };

export const commissionSchema = new Schema<ICommission>(
  {
    policyId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    policyNumber: { type: String, required: true, trim: true, maxlength: 50 },
    agentId: { type: Schema.Types.ObjectId, default: null },
    product: { type: String, enum: POLICY_TYPES, required: true },
    insurer: { type: String, trim: true, maxlength: 120, default: '' },
    insuranceCompanyId: { type: Schema.Types.ObjectId, default: null },
    premiumBasis: { type: String, enum: PREMIUM_BASES, required: true },
    premiumPaise: paise,
    calculation: { type: String, enum: CALCULATION_METHODS, required: true },
    rateBp: { ...bp, default: null },
    fixedPaise: { type: Number, min: 0, default: null },
    commissionPaise: paise,
    tdsBp: { ...bp, required: true, default: 0 },
    tdsPaise: paise,
    payoutPaise: paise,
    status: { type: String, enum: COMMISSION_STATUSES, default: 'Pending' },
    isOpen: { type: Boolean, default: true },
    notes: { type: String, trim: true, maxlength: 1000, default: null },
    approvedAt: { type: Date, default: null },
    approvedBy: { type: Schema.Types.ObjectId, default: null },
    paidAt: { type: Date, default: null },
    paidBy: { type: Schema.Types.ObjectId, default: null },
    paymentReference: { type: String, trim: true, maxlength: 120, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: Schema.Types.ObjectId, default: null },
    cancelReason: { type: String, trim: true, maxlength: 500, default: null },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
    history: { type: [historyEntrySchema], default: [] },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

commissionSchema.plugin(tenantScopePlugin);
// One open (not cancelled) commission per policy.
commissionSchema.index({ tenantId: 1, policyId: 1 }, { unique: true, partialFilterExpression: { isOpen: true } });
commissionSchema.index({ tenantId: 1, policyId: 1, createdAt: -1 });
commissionSchema.index({ tenantId: 1, agentId: 1, status: 1, createdAt: -1 });
commissionSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
