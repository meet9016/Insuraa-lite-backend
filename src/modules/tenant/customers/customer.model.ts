/**
 * Customer schema (tenant business data).
 *
 * `customerSchema` is registered per tenant database connection by core/db/tenantModels.ts;
 * services get the model for the current request with tenantModels().Customer.
 * tenantScopePlugin adds tenantId and filters every query to the current tenant (a second
 * safety layer inside a tenant's own database; the main isolation for LEGACY_SHARED tenants).
 * Indexes start with tenantId; email is unique per tenant, not globally. Email is optional (policy
 * PDFs often mask it): the unique index only covers customers that have one (partial index; existing
 * databases are updated once by tenantDatabase.ts, schema version 2).
 * `Customer` (the model on the shared platform connection) remains for legacy tenants, the data
 * migration and tests; request code uses tenantModels().
 */
import { Schema, model, Types, Model } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export interface ICustomer {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  name: string;
  email?: string;
  phone: string;
  dateOfBirth?: Date;
  gender?: 'Male' | 'Female' | 'Other';
  address?: {
    street?: string;
    city?: string;
    state?: string;
    zipCode?: string;
  };
  status: 'Lead' | 'Active' | 'Inactive';
  notes?: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export const customerSchema = new Schema<ICustomer>(
  {
    name: { type: String, required: [true, 'Customer name is required'], trim: true, minlength: 2 },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      match: [/^\S+@\S+\.\S+$/, 'Please provide a valid email address'],
    },
    phone: { type: String, required: [true, 'Customer phone number is required'], trim: true },
    dateOfBirth: Date,
    gender: { type: String, enum: ['Male', 'Female', 'Other'] },
    address: {
      street: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      zipCode: { type: String, trim: true },
    },
    status: { type: String, enum: ['Lead', 'Active', 'Inactive'], default: 'Active' },
    notes: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

// Adds tenantId + automatic tenant filtering on every query.
customerSchema.plugin(tenantScopePlugin);

// tenantId is always the first field: each query reads only that client's slice.
// Unique per client (not globally), only among customers that have an email.
customerSchema.index({ tenantId: 1, email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } });
customerSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
customerSchema.index({ tenantId: 1, phone: 1 });

export const Customer: Model<ICustomer> = model<ICustomer>('Customer', customerSchema);
