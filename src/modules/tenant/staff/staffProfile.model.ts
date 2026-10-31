/**
 * StaffProfile schema (tenant business data): what THIS organization records about one of its
 * members, e.g. designation, employee code and branch. Linked to the global User by userId; it
 * never holds a password, the login email or other global credentials, so one person can have a
 * different profile in each organization. Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export const EMPLOYMENT_STATUSES = ['Active', 'OnLeave', 'Resigned', 'Terminated'] as const;

export interface IStaffProfile {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  userId: Types.ObjectId;
  designation?: string;
  employeeCode?: string;
  branch?: string;
  department?: string;
  joiningDate?: Date;
  employmentStatus: (typeof EMPLOYMENT_STATUSES)[number];
  workPhone?: string;
  notes?: string;
  updatedBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export const staffProfileSchema = new Schema<IStaffProfile>(
  {
    userId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    designation: { type: String, trim: true, maxlength: 100 },
    employeeCode: { type: String, trim: true, maxlength: 40 },
    branch: { type: String, trim: true, maxlength: 100 },
    department: { type: String, trim: true, maxlength: 100 },
    joiningDate: Date,
    employmentStatus: { type: String, enum: EMPLOYMENT_STATUSES, default: 'Active' },
    workPhone: { type: String, trim: true, maxlength: 20 },
    notes: { type: String, trim: true, maxlength: 1000 },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

staffProfileSchema.plugin(tenantScopePlugin);
// One profile per member in this organization.
staffProfileSchema.index({ tenantId: 1, userId: 1 }, { unique: true });
// Employee codes are unique within the organization when used.
staffProfileSchema.index({ tenantId: 1, employeeCode: 1 }, { unique: true, partialFilterExpression: { employeeCode: { $type: 'string' } } });
