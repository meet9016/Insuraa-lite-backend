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
 *
 * Mobile: `phone` is kept as entered or printed, also when a PDF masks it ("XXXXXX9901").
 * phoneDigits (full 10-digit number, null when masked), phoneLast4 and phoneMasked are derived
 * from it on every save (and by customer.service on updates) for matching customers and families.
 * pan: the customer's PAN (upper case, validated), read from a policy PDF or entered; the strongest
 * signal for "same person" when policies are uploaded (autoSetup.service.ts).
 * familySuggestionIgnoredKey: the household suggestion this customer was in when someone chose
 * "Ignore" (familyMatch.service.ts); the suggestion comes back only if the household changes.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';
import { mobileKeys } from '../../../core/validation/contact.js';
import { withAutoCode } from '../codes/codes.js';

export interface ICustomer {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  /** Customer id shown to people (CUS-1001); given when the record is saved (codes/codes.ts). */
  code?: string;
  name: string;
  email?: string;
  pan?: string | null;
  phone: string;
  phoneDigits?: string | null;
  phoneLast4?: string | null;
  phoneMasked?: boolean;
  familySuggestionIgnoredKey?: string | null;
  /** The agent who owns this customer (created it from their portal); null for company customers. */
  ownerAgentId?: Types.ObjectId | null;
  dateOfBirth?: Date;
  gender?: 'Male' | 'Female' | 'Other';
  /** Individual (a person) or Corporate (a company); older records are Individual. */
  customerType?: 'Individual' | 'Corporate';
  firstName?: string;
  middleName?: string;
  lastName?: string;
  companyName?: string;
  source?: string;
  height?: string;
  weightKg?: number | null;
  maritalStatus?: 'Single' | 'Married' | 'Divorced' | 'Widowed';
  education?: string;
  /** Last 4 digits of the Aadhaar number (the full number is never stored). */
  aadhaarLast4?: string | null;
  address?: {
    street?: string;
    city?: string;
    state?: string;
    zipCode?: string;
    country?: string;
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
    pan: { type: String, trim: true, uppercase: true, match: [/^[A-Z]{5}[0-9]{4}[A-Z]$/, 'Enter a valid PAN (e.g. ABCDE1234F)'], default: null },
    phone: { type: String, required: [true, 'Customer phone number is required'], trim: true },
    phoneDigits: { type: String, default: null },
    phoneLast4: { type: String, default: null },
    phoneMasked: { type: Boolean, default: false },
    familySuggestionIgnoredKey: { type: String, default: null },
    ownerAgentId: { type: Schema.Types.ObjectId, default: null },
    dateOfBirth: Date,
    gender: { type: String, enum: ['Male', 'Female', 'Other'] },
    customerType: { type: String, enum: ['Individual', 'Corporate'], default: 'Individual' },
    firstName: { type: String, trim: true },
    middleName: { type: String, trim: true },
    lastName: { type: String, trim: true },
    companyName: { type: String, trim: true },
    source: { type: String, trim: true },
    height: { type: String, trim: true },
    weightKg: { type: Number, default: null },
    maritalStatus: { type: String, enum: ['Single', 'Married', 'Divorced', 'Widowed'] },
    education: { type: String, trim: true },
    aadhaarLast4: { type: String, default: null },
    address: {
      street: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      zipCode: { type: String, trim: true },
      country: { type: String, trim: true },
    },
    status: { type: String, enum: ['Lead', 'Active', 'Inactive'], default: 'Active' },
    notes: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

// Adds tenantId + automatic tenant filtering on every query.
customerSchema.plugin(tenantScopePlugin);
withAutoCode(customerSchema, 'customer');

customerSchema.pre('validate', function () {
  if (this.isModified('phone') || this.phoneLast4 === undefined) Object.assign(this, mobileKeys(this.phone));
});

// tenantId is always the first field: each query reads only that client's slice.
// Unique per client (not globally), only among customers that have an email.
customerSchema.index({ tenantId: 1, email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } });
customerSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
customerSchema.index({ tenantId: 1, phone: 1 });
// Matching customers and households by mobile number.
customerSchema.index({ tenantId: 1, phoneDigits: 1 });
customerSchema.index({ tenantId: 1, phoneLast4: 1 });
// Finding a customer by PAN (policy uploads).
customerSchema.index({ tenantId: 1, pan: 1 }, { partialFilterExpression: { pan: { $type: 'string' } } });
// An agent's own customers.
customerSchema.index({ tenantId: 1, ownerAgentId: 1 }, { partialFilterExpression: { ownerAgentId: { $type: 'objectId' } } });

export const Customer: Model<ICustomer> = model<ICustomer>('Customer', customerSchema);
