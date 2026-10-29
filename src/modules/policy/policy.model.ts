import { Schema, model, Document, Types } from 'mongoose';

export type PolicyType =
  | 'Health'
  | 'Motor'
  | 'Life'
  | 'Term Life'
  | 'Travel'
  | 'Home'
  | 'Commercial';

export type PolicyStatus = 'Active' | 'Expiring Soon' | 'Expired' | 'Pending' | 'Cancelled';

export type PaymentFrequency = 'Monthly' | 'Quarterly' | 'Half-Yearly' | 'Yearly' | 'One-Time';

export interface IPolicyDocument {
  name: string;
  url: string;
  uploadedAt: Date;
}

export interface IPolicy extends Document {
  policyNumber: string;
  customerId: Types.ObjectId;
  policyType: PolicyType;
  insurerName: string;
  planName: string;
  premiumAmount: number;
  coverageAmount: number;
  paymentFrequency: PaymentFrequency;
  startDate: Date;
  endDate: Date;
  status: PolicyStatus;
  documents: IPolicyDocument[];
  notes?: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const policyDocumentSchema = new Schema<IPolicyDocument>(
  {
    name: { type: String, required: true },
    url: { type: String, required: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const policySchema = new Schema<IPolicy>(
  {
    policyNumber: {
      type: String,
      required: [true, 'Policy number is required'],
      unique: true,
      trim: true,
      uppercase: true,
    },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: 'Customer',
      required: [true, 'Customer reference is required'],
    },
    policyType: {
      type: String,
      required: [true, 'Policy type is required'],
      enum: ['Health', 'Motor', 'Life', 'Term Life', 'Travel', 'Home', 'Commercial'],
    },
    insurerName: {
      type: String,
      required: [true, 'Insurer name is required'],
      trim: true,
    },
    planName: {
      type: String,
      required: [true, 'Plan name is required'],
      trim: true,
    },
    premiumAmount: {
      type: Number,
      required: [true, 'Premium amount is required'],
      min: [0, 'Premium amount cannot be negative'],
    },
    coverageAmount: {
      type: Number,
      required: [true, 'Coverage amount is required'],
      min: [0, 'Coverage amount cannot be negative'],
    },
    paymentFrequency: {
      type: String,
      enum: ['Monthly', 'Quarterly', 'Half-Yearly', 'Yearly', 'One-Time'],
      default: 'Yearly',
    },
    startDate: {
      type: Date,
      required: [true, 'Policy start date is required'],
    },
    endDate: {
      type: Date,
      required: [true, 'Policy end date is required'],
    },
    status: {
      type: String,
      enum: ['Active', 'Expiring Soon', 'Expired', 'Pending', 'Cancelled'],
      default: 'Active',
    },
    documents: [policyDocumentSchema],
    notes: {
      type: String,
      trim: true,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.__v;
        return ret;
      },
    },
  }
);

policySchema.index({ customerId: 1 });
policySchema.index({ status: 1 });
policySchema.index({ policyType: 1 });
policySchema.index({ endDate: 1 });
policySchema.index({ policyNumber: 'text', insurerName: 'text', planName: 'text' });

export const Policy = model<IPolicy>('Policy', policySchema);

