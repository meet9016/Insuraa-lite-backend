/**
 * Plan model (platform collection): the plans you sell, with price in paise,
 * billing interval, limits copied to the tenant on purchase, and feature flags.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { TenantLimits } from '../tenants/tenant.model.js';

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
  limits: TenantLimits;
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
      maxCustomers: { type: Number, default: null },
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
