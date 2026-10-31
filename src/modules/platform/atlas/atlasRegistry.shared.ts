/**
 * Shared rules and checks for the Atlas infrastructure registry (platform database), used by the
 * AtlasOrganization, AtlasProject, AtlasCluster and ProvisioningJob models, the AuditLog model and
 * the tenant model's `infra` sub-document.
 *
 * 1. Allowed values: statuses, provisioning steps, cleanup steps, the free-first (M0 only) tier
 *    policy, and the `environment` field every registry record carries. A record whose environment
 *    differs from the running APP_ENV fails validation, so a development process can neither
 *    create nor link production records (each environment also has its own platform database).
 * 2. Relationship checks (requireReference / requireSameTenant), run from the models' pre-validate
 *    hooks whenever a reference changes: the referenced record must exist, be in the same
 *    environment and, where both have one, belong to the same tenant. Failures throw
 *    RegistryIntegrityError with ids only, never secrets. References are always resolved on the
 *    server; models are looked up by name to avoid circular imports between registry models.
 */
import mongoose, { ClientSession, SchemaDefinitionProperty, Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { APP_ENVS, AppEnv } from '../../../config/env.schema.js';

// ---------------- 1. allowed values ----------------

export const REGISTRY_ENVIRONMENTS = APP_ENVS;
export type RegistryEnvironment = AppEnv;

/** Free-first policy: the registry can only describe free M0 clusters. No paid tier exists here. */
export const ALLOWED_CLUSTER_TIERS = ['M0'] as const;
export type ClusterTier = (typeof ALLOWED_CLUSTER_TIERS)[number];

export const CLUSTER_BACKING_PROVIDERS = ['AWS', 'GCP', 'AZURE'] as const;
export const CLUSTER_CONNECTION_STATUSES = ['UNKNOWN', 'CONNECTED', 'UNREACHABLE', 'PAUSED'] as const;
export const CLUSTER_STATES = ['CREATING', 'IDLE', 'UPDATING', 'REPAIRING', 'DELETING', 'DELETED'] as const;

export const ORGANIZATION_STATUSES = ['ACTIVE', 'FULL', 'DISABLED'] as const;
export const PROJECT_STATUSES = ['CREATING', 'READY', 'FAILED', 'DELETING', 'DELETED'] as const;

/** Cleanup of a failed job's resources (runs in the background, see provisioning.service.ts). */
export const CLEANUP_STATUSES = ['NONE', 'PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED'] as const;
export const ACTIVE_CLEANUP_STATUSES: readonly (typeof CLEANUP_STATUSES)[number][] = ['PENDING', 'IN_PROGRESS'];
export const CLEANUP_STEPS = ['VERIFY_OWNERSHIP', 'DELETE_DB_USER', 'DELETE_CLUSTER', 'WAIT_CLUSTER_DELETED', 'DELETE_PROJECT', 'CLEAR_REGISTRY'] as const;

export const PROVISIONING_STATUSES = ['PENDING', 'PROVISIONING', 'COMPLETED', 'WAITING_CAPACITY', 'FAILED_NEEDS_REVIEW'] as const;
export type ProvisioningStatus = (typeof PROVISIONING_STATUSES)[number];
/** Statuses in which a job still holds its (tenant, type) slot. */
export const ACTIVE_PROVISIONING_STATUSES: readonly ProvisioningStatus[] = ['PENDING', 'PROVISIONING', 'WAITING_CAPACITY'];
/** Allowed status changes. COMPLETED is final; FAILED_NEEDS_REVIEW can only be retried by an operator. */
export const PROVISIONING_TRANSITIONS: Record<ProvisioningStatus, readonly ProvisioningStatus[]> = {
  PENDING: ['PROVISIONING', 'WAITING_CAPACITY', 'FAILED_NEEDS_REVIEW'],
  PROVISIONING: ['PROVISIONING', 'PENDING', 'COMPLETED', 'WAITING_CAPACITY', 'FAILED_NEEDS_REVIEW'],
  WAITING_CAPACITY: ['PENDING', 'PROVISIONING', 'FAILED_NEEDS_REVIEW'],
  FAILED_NEEDS_REVIEW: ['PENDING'],
  COMPLETED: [],
};

export const PROVISIONING_JOB_TYPES = ['PROVISION_TENANT', 'DEPROVISION_TENANT', 'ROTATE_DB_PASSWORD'] as const;
export const PROVISIONING_STEPS = [
  'RESERVE_CAPACITY',
  'CREATE_PROJECT',
  'CREATE_CLUSTER',
  'WAIT_CLUSTER_READY',
  'CREATE_DB_USER',
  'CONFIGURE_NETWORK',
  'INITIALIZE_DATABASE',
  'VERIFY_CONNECTION',
  'SAVE_MAPPING',
  'ACTIVATE',
] as const;

/** Tenant infrastructure state shown on the tenant record (summary of its latest job). */
export const TENANT_INFRA_STATUSES = ['NOT_STARTED', 'PENDING', 'PROVISIONING', 'READY', 'WAITING_CAPACITY', 'FAILED_NEEDS_REVIEW', 'LEGACY_SHARED'] as const;
export type TenantInfraStatus = (typeof TENANT_INFRA_STATUSES)[number];
/**
 * LEGACY_SHARED: the tenant's business data still lives in the shared platform collections
 * (tenants created before dedicated databases, or while PROVISIONING_MODE=off). It is an explicit
 * state, never assumed from a missing value; data moves to the tenant database via the migration.
 */
export const TENANT_MIGRATION_STATUSES = ['NOT_REQUIRED', 'READY_TO_MIGRATE', 'IN_PROGRESS', 'VERIFIED', 'FAILED'] as const;
export type TenantMigrationStatus = (typeof TENANT_MIGRATION_STATUSES)[number];

/** Safe error codes only (e.g. ATLAS_RATE_LIMITED); never free text that could carry secrets. */
export const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const ATLAS_ID = /^[0-9a-f]{24}$/;

/**
 * Schema definition for the `environment` field: defaults to the running APP_ENV and must
 * equal it, so a process can only write records of its own environment.
 */
export const environmentField = (): SchemaDefinitionProperty<RegistryEnvironment> => ({
  type: String,
  enum: REGISTRY_ENVIRONMENTS,
  required: true,
  immutable: true,
  default: () => env.APP_ENV,
  validate: {
    validator: (value: string) => value === env.APP_ENV,
    message: 'environment must match the running APP_ENV',
  },
});

/** Removes Mongoose's version key from serialized registry documents. */
export const dropVersionKey = (_doc: unknown, ret: Record<string, unknown>) => {
  delete ret.__v;
  return ret;
};

// ---------------- 2. relationship checks ----------------

export class RegistryIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryIntegrityError';
  }
}

type RefModel = 'AtlasOrganization' | 'AtlasProject' | 'AtlasCluster' | 'ProvisioningJob' | 'Tenant' | 'Credential';

interface RefDoc {
  _id: Types.ObjectId;
  environment?: string;
  tenantId?: Types.ObjectId | null;
  infra?: { environment?: string };
  ownerId?: string;
  purpose?: string;
}

/** Loads a referenced record and checks it exists and shares the environment. */
export const requireReference = async (
  modelName: RefModel,
  id: Types.ObjectId | null | undefined,
  environment: RegistryEnvironment,
  label: string,
  session?: ClientSession | null
): Promise<RefDoc> => {
  if (!id) throw new RegistryIntegrityError(`${label} is required.`);
  const doc = (await mongoose
    .model(modelName)
    .findById(id)
    .select('environment tenantId infra.environment ownerId purpose')
    .session(session ?? null)
    .lean()) as RefDoc | null;
  if (!doc) throw new RegistryIntegrityError(`${label} ${id.toString()} does not exist.`);
  if (modelName !== 'Credential') {
    const refEnv = modelName === 'Tenant' ? doc.infra?.environment : doc.environment;
    if (refEnv !== environment) throw new RegistryIntegrityError(`${label} ${id.toString()} belongs to another environment.`);
  }
  return doc;
};

/** Both records name a tenant: it must be the same one. */
export const requireSameTenant = (a: Types.ObjectId | null | undefined, b: Types.ObjectId | null | undefined, label: string): void => {
  if (a && b && !a.equals(b)) throw new RegistryIntegrityError(`${label} belongs to a different tenant.`);
  if ((a && !b) || (!a && b)) throw new RegistryIntegrityError(`${label} tenant reference does not match.`);
};
