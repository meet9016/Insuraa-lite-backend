/**
 * Membership model (platform collection): links one user to one tenant with a role.
 * A staff member who works for two clients has one user and two memberships.
 * Not tenant-scoped by the plugin; services filter by tenantId explicitly.
 * Memberships have no endpoints of their own: the team module (modules/tenant/team) manages them.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { TENANT_ROLES, TenantRoleType } from './roles.js';
import { PERMISSIONS, Permission } from './permissions.js';

/**
 * "This user works in this tenant with this role."
 * A staff member shared by Client 1 and Client 3 has one user and two memberships.
 */
export interface IMembership {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  tenantId: Types.ObjectId;
  role: TenantRoleType;
  /** Legacy, unused: replaced by permissionGrants / permissionDenials. */
  permissions: string[];
  /** Explicit extra permissions in THIS organization (see permissions.ts). */
  permissionGrants: Permission[];
  /** Permissions removed from the role defaults in THIS organization. */
  permissionDenials: Permission[];
  /** suspended: switched off for now (e.g. an inactive agent), can be reactivated; disabled: removed. */
  status: 'invited' | 'active' | 'suspended' | 'disabled';
  invitedBy?: Types.ObjectId | null;
  /**
   * Agents created in the Agent Master before they had a login: the agent id their policies,
   * follow-ups and commissions already use (StaffProfile.userId). Set when they accept the login
   * invitation; their agent id in this organization is agentRef instead of userId.
   */
  agentRef?: Types.ObjectId | null;
  joinedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const membershipSchema = new Schema<IMembership>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
    role: { type: String, enum: TENANT_ROLES, required: true },
    permissions: { type: [String], default: [] },
    permissionGrants: { type: [{ type: String, enum: PERMISSIONS }], default: [] },
    permissionDenials: { type: [{ type: String, enum: PERMISSIONS }], default: [] },
    status: { type: String, enum: ['invited', 'active', 'suspended', 'disabled'], default: 'active' },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    agentRef: { type: Schema.Types.ObjectId, default: null },
    joinedAt: Date,
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

// Login: "which tenants can this user enter?"  + one membership per user per tenant.
membershipSchema.index({ userId: 1, tenantId: 1 }, { unique: true });
// Team page: "who works in this tenant?"
membershipSchema.index({ tenantId: 1, role: 1 });
// One login per Agent Master record.
membershipSchema.index({ tenantId: 1, agentRef: 1 }, { unique: true, partialFilterExpression: { agentRef: { $type: 'objectId' } } });

export const Membership: Model<IMembership> = model<IMembership>('Membership', membershipSchema);

/** The id a member is known by as an agent in this organization. */
export const agentIdOf = (m: Pick<IMembership, 'userId' | 'agentRef'>): Types.ObjectId => m.agentRef ?? m.userId;
