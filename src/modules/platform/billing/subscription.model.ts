/**
 * Subscription model (platform collection): one row per plan purchase.
 * Keeps a frozen planSnapshot of what was bought, the billing period, and gateway ids.
 * The tenant's currentSubscriptionId points at the live one.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { PlanLimits } from '../plans/plan.model.js';

export const SUBSCRIPTION_STATUSES = ['active', 'past_due', 'cancelled', 'expired'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** One row per plan purchase. The tenant points at its current one. */
export interface ISubscription {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  planId: Types.ObjectId;
  /** Frozen copy of what the client bought, so later plan edits don't rewrite history. */
  planSnapshot: {
    code: string;
    name: string;
    priceInPaise: number;
    currency: string;
    interval: 'month' | 'year';
    limits: PlanLimits;
    features: string[];
  };
  status: SubscriptionStatus;
  /** Policy credits granted with this purchase (plan credits x periods paid; null = unlimited). */
  policyCredits?: number | null;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
  gateway: 'manual' | 'razorpay' | 'stripe';
  gatewaySubscriptionId?: string;
  createdBy?: Types.ObjectId | null;
  cancelledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const subscriptionSchema = new Schema<ISubscription>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
    planId: { type: Schema.Types.ObjectId, ref: 'Plan', required: true },
    planSnapshot: {
      code: String,
      name: String,
      priceInPaise: Number,
      currency: String,
      interval: { type: String, enum: ['month', 'year'] },
      limits: { maxUsers: Number, policyCredits: Number },
      features: [String],
    },
    status: { type: String, enum: SUBSCRIPTION_STATUSES, default: 'active' },
    policyCredits: { type: Number, default: null },
    currentPeriodStart: { type: Date, required: true },
    currentPeriodEnd: { type: Date, required: true },
    cancelAtPeriodEnd: { type: Boolean, default: false },
    gateway: { type: String, enum: ['manual', 'razorpay', 'stripe'], default: 'manual' },
    gatewaySubscriptionId: String,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    cancelledAt: Date,
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

subscriptionSchema.index({ tenantId: 1, createdAt: -1 });
// Renewal job: active subscriptions whose period has ended.
subscriptionSchema.index({ status: 1, currentPeriodEnd: 1 });
subscriptionSchema.index({ gatewaySubscriptionId: 1 }, { unique: true, sparse: true });

export const Subscription: Model<ISubscription> = model<ISubscription>('Subscription', subscriptionSchema);
