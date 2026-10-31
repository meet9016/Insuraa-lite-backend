/**
 * Payment model (platform collection): one row per payment, manual or from a gateway.
 * The unique sparse index on gatewayPaymentId makes a webhook delivered twice harmless.
 */
import { Schema, model, Types, Model } from 'mongoose';

/** One row per payment attempt or manual payment record. */
export interface IPayment {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  subscriptionId?: Types.ObjectId | null;
  amountInPaise: number;
  currency: string;
  status: 'pending' | 'paid' | 'failed' | 'refunded';
  gateway: 'manual' | 'razorpay' | 'stripe';
  gatewayPaymentId?: string;
  gatewayOrderId?: string;
  note?: string;
  paidAt?: Date;
  createdBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const paymentSchema = new Schema<IPayment>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
    subscriptionId: { type: Schema.Types.ObjectId, ref: 'Subscription', default: null },
    amountInPaise: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    status: { type: String, enum: ['pending', 'paid', 'failed', 'refunded'], default: 'pending' },
    gateway: { type: String, enum: ['manual', 'razorpay', 'stripe'], default: 'manual' },
    gatewayPaymentId: String,
    gatewayOrderId: String,
    note: String,
    paidAt: Date,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

paymentSchema.index({ tenantId: 1, createdAt: -1 });
// Webhooks can arrive twice; this makes the second one a no-op.
paymentSchema.index({ gatewayPaymentId: 1 }, { unique: true, sparse: true });

export const Payment: Model<IPayment> = model<IPayment>('Payment', paymentSchema);
