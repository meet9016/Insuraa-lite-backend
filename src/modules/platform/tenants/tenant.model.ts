/**
 * Tenant model (platform collection): one document per client company.
 *
 * `lifecycle` is the single source of truth for the company's state (provisioning, trial, expired,
 * paid, suspended, deletion) and its trial/retention dates; see tenantLifecycle.ts. It is changed
 * only through TenantLifecycleService. `entitlements` holds the policy quota and AI credits (trial
 * now, purchased later). Also: current plan and subscription, user/customer limits and counters,
 * contact details (address, phone, verified GST) and settings.
 *
 * `infra` links the tenant to its own Atlas resources (registry records in modules/platform/atlas)
 * and summarises its provisioning state. It holds references only: the database password lives
 * encrypted in a Credential (H3). When a reference changes, the hook checks it exists, is in the
 * same environment and belongs to THIS tenant. New tenants start at NOT_STARTED; nothing here
 * provisions anything. TenantService.toPublic() does not include `infra`.
 *
 * `activity` is when the company's own users last signed in / used the software (any user of the
 * company; written by tenantActivity.service.ts, UTC). `crm` is Insuraa's sales view of the client:
 * the assigned staff member and summaries kept in step with the CRM notes (crm/clientNote.model.ts),
 * so the client list can filter and sort on them without reading the notes.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { RegistryEnvironment, TENANT_INFRA_STATUSES, TENANT_MIGRATION_STATUSES, TenantMigrationStatus, environmentField, requireReference, RegistryIntegrityError } from '../atlas/atlasRegistry.shared.js';
// Registered here so the reference checks below can resolve them by name.
import '../atlas/atlasOrganization.model.js';
import '../atlas/atlasProject.model.js';
import '../atlas/atlasCluster.model.js';
import '../atlas/provisioningJob.model.js';
import '../credentials/credential.model.js';
import { LIFECYCLE_STATES, TenantLifecycle } from './tenantLifecycle.js';

export const ENTITLEMENT_SOURCES = ['none', 'trial', 'subscription'] as const;
export const DELETION_STEPS = ['VERIFY_OWNERSHIP', 'DELETE_DB_USER', 'DELETE_CLUSTER', 'WAIT_CLUSTER_DELETED', 'DELETE_PROJECT', 'CLEAR_REGISTRY', 'DELETE_SHARED_DATA', 'REMOVE_ACCESS', 'FINALIZE'] as const;
export type DeletionStep = (typeof DELETION_STEPS)[number];

/** A countable allowance: null `assigned` = unlimited. `used` never goes down when items are deleted. */
export interface Allowance {
  assigned: number | null;
  used: number;
}

/**
 * Policy credits (AI uploads): the company's pool. `allocated` is the sum of the credits reserved for
 * agents (Membership.policyCredits.allocated) and `agentUsed` what agents have used of them; both are
 * kept in step with the memberships by policyCredits.service.ts, in the same transactions.
 */
export interface CreditAllowance extends Allowance {
  allocated?: number;
  agentUsed?: number;
}

export interface TenantEntitlements {
  source: (typeof ENTITLEMENT_SOURCES)[number];
  policies: Allowance;
  /** Policy credits: one per policy PDF uploaded and read by the AI. */
  aiCredits: CreditAllowance;
  assignedAt?: Date | null;
}

/** Progress of a Super Admin-confirmed permanent deletion (run by the provisioning worker). */
export interface TenantDeletion {
  requestedAt?: Date | null;
  requestedBy?: Types.ObjectId | null;
  /** When the current run started (the request, or the latest "Retry deletion"); the time limit counts from here. */
  runStartedAt?: Date | null;
  step?: DeletionStep | null;
  attempts: number;
  errorCode?: string | null;
  nextAttemptAt?: Date | null;
  completedAt?: Date | null;
  lease: { owner?: string | null; expiresAt?: Date | null };
  /** Users who belonged to the client, saved before its memberships are removed (REMOVE_ACCESS can resume). */
  memberUserIds?: Types.ObjectId[] | null;
}

/** Limits copied from the plan at purchase time. null = unlimited. */
export interface TenantLimits {
  maxUsers: number | null;
  maxCustomers: number | null;
}

export interface TenantUsage {
  users: number;
  customers: number;
}

export type UsageKey = keyof TenantUsage;

/** Maps a usage counter to the limit that caps it. */
export const LIMIT_FOR: Record<UsageKey, keyof TenantLimits> = {
  users: 'maxUsers',
  customers: 'maxCustomers',
};

/** The tenant's own infrastructure: references and state only, never secrets. */
export interface TenantInfra {
  environment: RegistryEnvironment;
  status: (typeof TENANT_INFRA_STATUSES)[number];
  organizationId?: Types.ObjectId | null;
  projectId?: Types.ObjectId | null;
  clusterId?: Types.ObjectId | null;
  /** The tenant's database inside its cluster, e.g. insuraa_t000123. */
  databaseName?: string | null;
  /** The tenant's database user name (not secret); the password is in credentialId. */
  databaseUser?: string | null;
  /** Encrypted database password (Credential, purpose tenant-db-password, owner = tenant id). */
  credentialId?: Types.ObjectId | null;
  lastJobId?: Types.ObjectId | null;
  readyAt?: Date | null;
  /** Moving data from the shared platform collections (LEGACY_SHARED) into the tenant database. */
  migration?: {
    status: TenantMigrationStatus;
    startedAt?: Date | null;
    verifiedAt?: Date | null;
    switchedAt?: Date | null;
    errorCode?: string | null;
    collections: { name: string; sourceCount: number; copiedCount: number; verified: boolean }[];
  };
}

/** When the company's users last used Insuraa (any user; UTC). */
export interface TenantActivity {
  /** Latest successful sign-in into this company (login, workspace picker, switch, registration, invitation). */
  lastLoginAt?: Date | null;
  /** Latest meaningful request by a user of this company (throttled; see tenantActivity.service.ts). */
  lastActiveAt?: Date | null;
}

/** Insuraa's sales view of the client (platform data; see modules/platform/crm). */
export interface TenantCrm {
  /** The Insuraa staff member (user with a platformRole) responsible for this client. */
  assignedStaffId?: Types.ObjectId | null;
  assignedAt?: Date | null;
  /** Latest recorded interaction (CRM note). */
  lastInteractionAt?: Date | null;
  /** Earliest pending follow-up. */
  nextFollowUpAt?: Date | null;
}

/** One document per client company. */
export interface ITenant {
  _id: Types.ObjectId;
  name: string;
  slug: string;
  /** Set when the owner exists: at registration, or when the invited owner accepts (Super Admin create). */
  ownerUserId?: Types.ObjectId | null;
  lifecycle: TenantLifecycle & { deletion?: TenantDeletion };
  entitlements: TenantEntitlements;
  currentPlanId?: Types.ObjectId | null;
  currentSubscriptionId?: Types.ObjectId | null;
  limits: TenantLimits;
  usage: TenantUsage;
  settings: {
    logoUrl?: string;
    timezone: string;
    currency: string;
  };
  contact: {
    phone?: string;
    gstNumber?: string;
    /** Set when the GST number was verified with the configured provider (registration). */
    gstVerifiedAt?: Date | null;
    address?: { line1: string; line2?: string; city: string; state: string; country: string; pincode: string } | null;
  };
  infra: TenantInfra;
  activity?: TenantActivity;
  crm?: TenantCrm;
  createdBy?: Types.ObjectId | null;
  /** How the client was created: by a Super Admin, by public registration, or by the seed script. */
  origin?: 'superadmin' | 'registration' | 'seed' | null;
  createdAt: Date;
  updatedAt: Date;
}

const tenantSchema = new Schema<ITenant>(
  {
    name: { type: String, required: true, trim: true, maxlength: 150 },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    lifecycle: {
      state: { type: String, enum: LIFECYCLE_STATES, required: true },
      stateChangedAt: { type: Date, default: null },
      trialStartedAt: { type: Date, default: null },
      trialEndsAt: { type: Date, default: null },
      trialDays: { type: Number, default: null, min: 1, max: 90 },
      retentionEndsAt: { type: Date, default: null },
      convertedAt: { type: Date, default: null },
      suspendedReason: { type: String, default: null, maxlength: 300 },
      suspendedFromState: { type: String, enum: [...LIFECYCLE_STATES, null], default: null },
      expiringNoticeAt: { type: Date, default: null },
      history: {
        type: [
          {
            from: { type: String, enum: [...LIFECYCLE_STATES, null], default: null },
            to: { type: String, enum: LIFECYCLE_STATES, required: true },
            at: { type: Date, required: true },
            actor: { kind: { type: String, required: true }, id: { type: String, default: null } },
            reason: { type: String, default: null, maxlength: 300 },
            _id: false,
          },
        ],
        default: [],
      },
      deletion: {
        requestedAt: { type: Date, default: null },
        requestedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        runStartedAt: { type: Date, default: null },
        step: { type: String, enum: [...DELETION_STEPS, null], default: null },
        attempts: { type: Number, default: 0, min: 0 },
        errorCode: { type: String, default: null, match: /^[A-Z][A-Z0-9_]{1,63}$/ },
        nextAttemptAt: { type: Date, default: null },
        completedAt: { type: Date, default: null },
        lease: { owner: { type: String, default: null }, expiresAt: { type: Date, default: null } },
        memberUserIds: { type: [Schema.Types.ObjectId], default: undefined },
      },
    },
    entitlements: {
      source: { type: String, enum: ENTITLEMENT_SOURCES, default: 'none' },
      policies: { assigned: { type: Number, default: 0, min: 0 }, used: { type: Number, default: 0, min: 0 } },
      aiCredits: {
        assigned: { type: Number, default: 0, min: 0 },
        used: { type: Number, default: 0, min: 0 },
        allocated: { type: Number, default: 0, min: 0 },
        agentUsed: { type: Number, default: 0, min: 0 },
      },
      assignedAt: { type: Date, default: null },
    },
    currentPlanId: { type: Schema.Types.ObjectId, ref: 'Plan', default: null },
    currentSubscriptionId: { type: Schema.Types.ObjectId, ref: 'Subscription', default: null },
    limits: {
      maxUsers: { type: Number, default: 3 },
      maxCustomers: { type: Number, default: 100 },
    },
    usage: {
      users: { type: Number, default: 0, min: 0 },
      customers: { type: Number, default: 0, min: 0 },
    },
    settings: {
      logoUrl: String,
      timezone: { type: String, default: 'Asia/Kolkata' },
      currency: { type: String, default: 'INR' },
    },
    contact: {
      phone: { type: String, trim: true },
      gstNumber: { type: String, trim: true, uppercase: true },
      gstVerifiedAt: { type: Date, default: null },
      address: {
        type: {
          line1: { type: String, required: true, trim: true, maxlength: 200 },
          line2: { type: String, trim: true, maxlength: 200 },
          city: { type: String, required: true, trim: true, maxlength: 100 },
          state: { type: String, required: true, trim: true, maxlength: 100 },
          country: { type: String, required: true, trim: true, maxlength: 100 },
          pincode: { type: String, required: true, match: /^[1-9][0-9]{5}$/ },
          _id: false,
        },
        default: null,
      },
    },
    infra: {
      environment: environmentField(),
      status: { type: String, enum: TENANT_INFRA_STATUSES, default: 'NOT_STARTED' },
      organizationId: { type: Schema.Types.ObjectId, ref: 'AtlasOrganization', default: null },
      projectId: { type: Schema.Types.ObjectId, ref: 'AtlasProject', default: null },
      clusterId: { type: Schema.Types.ObjectId, ref: 'AtlasCluster', default: null },
      databaseName: { type: String, default: null, match: [/^[A-Za-z0-9_-]{1,38}$/, 'databaseName must be 1-38 letters, digits, _ or -'] },
      databaseUser: { type: String, default: null, match: [/^[A-Za-z0-9_-]{1,64}$/, 'databaseUser must be 1-64 letters, digits, _ or -'] },
      credentialId: { type: Schema.Types.ObjectId, ref: 'Credential', default: null },
      lastJobId: { type: Schema.Types.ObjectId, ref: 'ProvisioningJob', default: null },
      readyAt: { type: Date, default: null },
      migration: {
        status: { type: String, enum: TENANT_MIGRATION_STATUSES, default: 'NOT_REQUIRED' },
        startedAt: { type: Date, default: null },
        verifiedAt: { type: Date, default: null },
        switchedAt: { type: Date, default: null },
        errorCode: { type: String, default: null, match: /^[A-Z][A-Z0-9_]{1,63}$/ },
        /** Per collection: documents in the shared source and copied to the tenant database. */
        collections: { type: [{ name: String, sourceCount: Number, copiedCount: Number, verified: Boolean, _id: false }], default: [] },
      },
    },
    activity: {
      lastLoginAt: { type: Date, default: null },
      lastActiveAt: { type: Date, default: null },
    },
    crm: {
      assignedStaffId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
      assignedAt: { type: Date, default: null },
      lastInteractionAt: { type: Date, default: null },
      nextFollowUpAt: { type: Date, default: null },
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    origin: { type: String, enum: ['superadmin', 'registration', 'seed', null], default: null },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

// Each linked resource must exist, share this environment and belong to THIS tenant.
tenantSchema.pre('validate', async function () {
  const infra = this.infra;
  if (!infra) return;
  const session = this.$session();
  const env = infra.environment;
  const mine = (owner: Types.ObjectId | null | undefined, label: string) => {
    if (!owner || !owner.equals(this._id)) throw new RegistryIntegrityError(`${label} belongs to a different tenant.`);
  };
  if (this.isModified('infra.organizationId') && infra.organizationId) {
    await requireReference('AtlasOrganization', infra.organizationId, env, 'Organization', session);
  }
  if (this.isModified('infra.projectId') && infra.projectId) {
    mine((await requireReference('AtlasProject', infra.projectId, env, 'Project', session)).tenantId, 'Project');
  }
  if (this.isModified('infra.clusterId') && infra.clusterId) {
    mine((await requireReference('AtlasCluster', infra.clusterId, env, 'Cluster', session)).tenantId, 'Cluster');
  }
  if (this.isModified('infra.credentialId') && infra.credentialId) {
    const credential = await requireReference('Credential', infra.credentialId, env, 'Credential', session);
    if (credential.purpose !== 'tenant-db-password' || credential.ownerId !== this._id.toString()) {
      throw new RegistryIntegrityError('Credential belongs to a different tenant or purpose.');
    }
  }
  if (this.isModified('infra.lastJobId') && infra.lastJobId) {
    mine((await requireReference('ProvisioningJob', infra.lastJobId, env, 'Provisioning job', session)).tenantId, 'Provisioning job');
  }
});

// Lifecycle job: trials that are ending / ended, retention periods that are over.
tenantSchema.index({ 'lifecycle.state': 1, 'lifecycle.trialEndsAt': 1 });
tenantSchema.index({ 'lifecycle.state': 1, 'lifecycle.retentionEndsAt': 1 });
// Worker: deletions due.
tenantSchema.index({ 'lifecycle.state': 1, 'lifecycle.deletion.nextAttemptAt': 1 });
// Stop repeat trials by GST number.
tenantSchema.index({ 'contact.gstNumber': 1 }, { sparse: true });
// Registration: one company per mobile number and per GST number (closes the race between two
// registrations completing at the same time). Only registered companies, so existing data is unaffected.
tenantSchema.index({ 'contact.phone': 1 }, { name: 'registration_phone_unique', unique: true, partialFilterExpression: { origin: 'registration', 'contact.phone': { $type: 'string' } } });
tenantSchema.index({ 'contact.gstNumber': 1 }, { name: 'registration_gst_unique', unique: true, partialFilterExpression: { origin: 'registration', 'contact.gstNumber': { $type: 'string' } } });

// CRM: a staff member's clients by activity, and the client list's activity / follow-up filters and sorts.
tenantSchema.index({ 'crm.assignedStaffId': 1, 'activity.lastActiveAt': -1 });
tenantSchema.index({ 'activity.lastActiveAt': -1 });
tenantSchema.index({ 'crm.nextFollowUpAt': 1 }, { partialFilterExpression: { 'crm.nextFollowUpAt': { $type: 'date' } } });

export const Tenant: Model<ITenant> = model<ITenant>('Tenant', tenantSchema);
