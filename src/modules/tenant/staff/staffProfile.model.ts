/**
 * StaffProfile schema (tenant business data): what THIS organization records about one of its
 * members, e.g. designation, employee code and branch. Linked to the global User by userId; it
 * never holds a password, the login email or other global credentials, so one person can have a
 * different profile in each organization. Registered per tenant connection (core/db/tenantModels.ts).
 * Agents keep their agent code and address here too (agents module); agent codes are unique in the organization.
 *
 * Agent Master records (isAgent): an agent or sub-agent the agency works with. userId is the
 * AGENT ID used by policies, follow-ups and commissions. For an agent who joined through a team
 * invitation it is their user id; for one created in the Agent Master it is a new id, and the
 * login (if any) is linked later through the invitation (Membership.agentRef = this userId).
 * firstName / lastName / contactEmail are the record's own details (the login's name and email
 * stay on the account). agentStatus is used while the agent has no login (with a login, the
 * membership status decides). parentAgentId: the agent this sub-agent reports to (one level:
 * a parent never has a parent itself; checked in agent.service.ts).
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
  agentCode?: string;
  address?: string;
  branch?: string;
  department?: string;
  joiningDate?: Date;
  employmentStatus: (typeof EMPLOYMENT_STATUSES)[number];
  workPhone?: string;
  notes?: string;
  isAgent?: boolean;
  firstName?: string;
  lastName?: string;
  contactEmail?: string;
  pincode?: string;
  parentAgentId?: Types.ObjectId | null;
  agentStatus?: 'active' | 'inactive';
  createdBy?: Types.ObjectId | null;
  updatedBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export const staffProfileSchema = new Schema<IStaffProfile>(
  {
    userId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    designation: { type: String, trim: true, maxlength: 100 },
    employeeCode: { type: String, trim: true, maxlength: 40 },
    agentCode: { type: String, trim: true, uppercase: true, maxlength: 40 },
    address: { type: String, trim: true, maxlength: 300 },
    branch: { type: String, trim: true, maxlength: 100 },
    department: { type: String, trim: true, maxlength: 100 },
    joiningDate: Date,
    employmentStatus: { type: String, enum: EMPLOYMENT_STATUSES, default: 'Active' },
    workPhone: { type: String, trim: true, maxlength: 20 },
    notes: { type: String, trim: true, maxlength: 1000 },
    isAgent: { type: Boolean, default: false },
    firstName: { type: String, trim: true, maxlength: 60 },
    lastName: { type: String, trim: true, maxlength: 60 },
    contactEmail: { type: String, trim: true, lowercase: true, maxlength: 120 },
    pincode: { type: String, trim: true, maxlength: 10 },
    parentAgentId: { type: Schema.Types.ObjectId, default: null },
    agentStatus: { type: String, enum: ['active', 'inactive'], default: 'active' },
    createdBy: { type: Schema.Types.ObjectId, default: null },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

staffProfileSchema.plugin(tenantScopePlugin);
// One profile per member in this organization.
staffProfileSchema.index({ tenantId: 1, userId: 1 }, { unique: true });
// Employee codes are unique within the organization when used.
staffProfileSchema.index({ tenantId: 1, employeeCode: 1 }, { unique: true, partialFilterExpression: { employeeCode: { $type: 'string' } } });
// Agent codes are unique within the organization when used.
staffProfileSchema.index({ tenantId: 1, agentCode: 1 }, { unique: true, partialFilterExpression: { agentCode: { $type: 'string' } } });
// Sub-agents of an agent; the Agent Master list.
staffProfileSchema.index({ tenantId: 1, parentAgentId: 1 });
staffProfileSchema.index({ tenantId: 1, isAgent: 1 });
