/**
 * Plan model (platform collection): the plans you sell, with price in paise,
 * billing interval, limits applied to the tenant on purchase, and feature flags.
 *
 * Limits: users (seats) and POLICY CREDITS per billing period (e.g. Silver 1,000 / Gold 5,000 /
 * Platinum 10,000 a year): one credit per policy PDF uploaded and read by the AI. Plans no longer
 * limit customers. null = unlimited.
 */
import { Schema, model, Types, Model } from 'mongoose';

export interface PlanLimits {
  maxUsers: number | null;
  /** Policy credits for one billing period (a yearly plan: per year). null = unlimited. */
  policyCredits: number | null;
}

/**
 * What you sell. Never change the price of a plan clients already bought:
 * create a new plan (new code or version) and deactivate the old one.
 */
export interface IPlan {
  _id: Types.ObjectId;
  code: string;
  name: string;
  description?: string;
  priceInPaise: number;
  currency: string;
  interval: 'month' | 'year';
  limits: PlanLimits;
  features: string[];
  isActive: boolean;
  isPublic: boolean;
  version: number;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

const planSchema = new Schema<IPlan>(
  {
    code: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: String,
    priceInPaise: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    interval: { type: String, enum: ['month', 'year'], required: true },
    limits: {
      maxUsers: { type: Number, default: null },
      policyCredits: { type: Number, default: null, min: 1 },
    },
    features: { type: [String], default: [] },
    isActive: { type: Boolean, default: true },
    isPublic: { type: Boolean, default: true },
    version: { type: Number, default: 1 },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

planSchema.index({ isActive: 1, sortOrder: 1 });

export const Plan: Model<IPlan> = model<IPlan>('Plan', planSchema);
