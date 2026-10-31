/**
 * ProvisioningJob model (platform collection `provisioningjobs`): one unit of infrastructure
 * work for one tenant (e.g. provision its project, cluster and database user). The worker that
 * runs jobs comes in a later phase; this file only defines and protects the record.
 *
 * Duplicate prevention, enforced by unique indexes:
 * - (environment, idempotencyKey): the same request (e.g. a double click) maps to one job.
 * - activeSlot = "<tenantId>:<type>" while the job is PENDING, PROVISIONING or WAITING_CAPACITY,
 *   removed when it finishes: a tenant can't have two active jobs of the same type.
 * Status changes must follow PROVISIONING_TRANSITIONS (COMPLETED is final). Errors are stored as
 * safe codes only, never messages. `lease` lets exactly one worker own a job until it expires.
 * `cleanup` tracks the background removal of a FAILED_NEEDS_REVIEW job's Atlas resources
 * (status, current step, attempts, safe error code, next attempt); it never changes `status`.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { ACTIVE_PROVISIONING_STATUSES, CLEANUP_STATUSES, CLEANUP_STEPS, PROVISIONING_JOB_TYPES, PROVISIONING_STATUSES, PROVISIONING_STEPS, PROVISIONING_TRANSITIONS, ProvisioningStatus, RegistryEnvironment, SAFE_ERROR_CODE, environmentField, dropVersionKey, requireReference, requireSameTenant, RegistryIntegrityError } from './atlasRegistry.shared.js';

export interface IProvisioningJob {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  environment: RegistryEnvironment;
  type: (typeof PROVISIONING_JOB_TYPES)[number];
  status: ProvisioningStatus;
  currentStep?: (typeof PROVISIONING_STEPS)[number] | null;
  idempotencyKey: string;
  /** Set only while the job is active; unique, so one active job per tenant and type. */
  activeSlot?: string | null;
  attempts: number;
  maxAttempts: number;
  errorCode?: string | null;
  nextRetryAt?: Date | null;
  /** When the current step began (e.g. to time out waiting for a cluster). */
  stepStartedAt?: Date | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
  lease: { owner?: string | null; expiresAt?: Date | null };
  /** Resources created so far, so a retry continues instead of creating duplicates. */
  organizationId?: Types.ObjectId | null;
  /** Set when the project slot this job reserved was given back (each reservation at most once). */
  slotReleasedAt?: Date | null;
  projectId?: Types.ObjectId | null;
  clusterId?: Types.ObjectId | null;
  /** Atlas's own reason for the last failure (safe: HTTP status, Atlas errorCode, masked call). */
  atlasError?: { status?: number | null; code?: string | null; operation?: string | null } | null;
  cleanup: {
    status: (typeof CLEANUP_STATUSES)[number];
    step?: (typeof CLEANUP_STEPS)[number] | null;
    attempts: number;
    errorCode?: string | null;
    requestedAt?: Date | null;
    stepStartedAt?: Date | null;
    nextAttemptAt?: Date | null;
    completedAt?: Date | null;
  };
  createdAt: Date;
  updatedAt: Date;
}

const provisioningJobSchema = new Schema<IProvisioningJob>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, immutable: true },
    environment: environmentField(),
    type: { type: String, enum: PROVISIONING_JOB_TYPES, required: true, immutable: true },
    status: { type: String, enum: PROVISIONING_STATUSES, default: 'PENDING' },
    currentStep: { type: String, enum: [...PROVISIONING_STEPS, null], default: null },
    idempotencyKey: { type: String, required: true, immutable: true, match: [/^[A-Za-z0-9_-]{8,128}$/, 'idempotencyKey must be 8-128 letters, digits, _ or -'] },
    activeSlot: { type: String, default: null },
    attempts: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 8, min: 1, max: 50 },
    errorCode: { type: String, default: null, match: [SAFE_ERROR_CODE, 'errorCode must be an UPPER_SNAKE_CASE code'] },
    nextRetryAt: { type: Date, default: null },
    stepStartedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    lease: {
      owner: { type: String, default: null, match: /^[A-Za-z0-9:._-]{1,128}$/ },
      expiresAt: { type: Date, default: null },
    },
    organizationId: { type: Schema.Types.ObjectId, ref: 'AtlasOrganization', default: null },
    slotReleasedAt: { type: Date, default: null },
    projectId: { type: Schema.Types.ObjectId, ref: 'AtlasProject', default: null },
    clusterId: { type: Schema.Types.ObjectId, ref: 'AtlasCluster', default: null },
    atlasError: {
      status: { type: Number, default: null },
      code: { type: String, default: null, match: [/^[A-Z0-9_]{1,80}$/, 'atlasError.code must be an Atlas error code'] },
      operation: { type: String, default: null, maxlength: 120 },
    },
    cleanup: {
      status: { type: String, enum: CLEANUP_STATUSES, default: 'NONE' },
      step: { type: String, enum: [...CLEANUP_STEPS, null], default: null },
      attempts: { type: Number, default: 0, min: 0 },
      errorCode: { type: String, default: null, match: [SAFE_ERROR_CODE, 'cleanup.errorCode must be an UPPER_SNAKE_CASE code'] },
      requestedAt: { type: Date, default: null },
      stepStartedAt: { type: Date, default: null },
      nextAttemptAt: { type: Date, default: null },
      completedAt: { type: Date, default: null },
    },
  },
  { timestamps: true, strict: 'throw', toJSON: { transform: dropVersionKey }, toObject: { transform: dropVersionKey } }
);

// The same request never creates a second job.
provisioningJobSchema.index({ environment: 1, idempotencyKey: 1 }, { unique: true });
// One active job per tenant and type.
provisioningJobSchema.index({ activeSlot: 1 }, { unique: true, partialFilterExpression: { activeSlot: { $type: 'string' } } });
// Worker: due jobs by status and retry time.
provisioningJobSchema.index({ status: 1, nextRetryAt: 1 });
// Tenant history.
provisioningJobSchema.index({ tenantId: 1, createdAt: -1 });
// Worker: due cleanups.
provisioningJobSchema.index({ 'cleanup.status': 1, 'cleanup.nextAttemptAt': 1 });

// Remember the last stored status (after load and after each save) to check transitions.
const rememberStatus = function (doc: unknown) {
  const job = doc as { status: ProvisioningStatus; $loadedStatus?: ProvisioningStatus };
  job.$loadedStatus = job.status;
};
provisioningJobSchema.post('init', rememberStatus);
provisioningJobSchema.post('save', rememberStatus);

provisioningJobSchema.pre('validate', async function () {
  // Unknown values are reported by the enum validator; the rules below need a known status.
  if (!PROVISIONING_STATUSES.includes(this.status)) return;
  const loaded = (this as unknown as { $loadedStatus?: ProvisioningStatus }).$loadedStatus;
  if (!this.isNew && this.isModified('status') && loaded && !PROVISIONING_TRANSITIONS[loaded].includes(this.status)) {
    throw new RegistryIntegrityError(`Provisioning job cannot move from ${loaded} to ${this.status}.`);
  }
  if (this.isNew && !['PENDING', 'WAITING_CAPACITY'].includes(this.status)) {
    throw new RegistryIntegrityError('A new provisioning job must start as PENDING or WAITING_CAPACITY.');
  }

  this.activeSlot = ACTIVE_PROVISIONING_STATUSES.includes(this.status) ? `${this.tenantId.toString()}:${this.type}` : null;
  if (this.status === 'COMPLETED' && !this.completedAt) this.completedAt = new Date();
  if (this.status === 'PROVISIONING' && !this.startedAt) this.startedAt = new Date();

  const session = this.$session();
  if (this.isNew) await requireReference('Tenant', this.tenantId, this.environment, 'Tenant', session);
  if (this.isModified('organizationId') && this.organizationId) {
    await requireReference('AtlasOrganization', this.organizationId, this.environment, 'Organization', session);
  }
  if (this.isModified('projectId') && this.projectId) {
    const project = await requireReference('AtlasProject', this.projectId, this.environment, 'Project', session);
    requireSameTenant(project.tenantId, this.tenantId, 'Project');
  }
  if (this.isModified('clusterId') && this.clusterId) {
    const cluster = await requireReference('AtlasCluster', this.clusterId, this.environment, 'Cluster', session);
    requireSameTenant(cluster.tenantId, this.tenantId, 'Cluster');
  }
});

// Status and activeSlot change only through document save(), where the rules above run.
// Query updates (e.g. a worker claiming a lease with findOneAndUpdate) may not touch them.
const GUARDED_PATHS = ['status', 'activeSlot'];
const touchesGuardedPath = (update: Record<string, unknown> | null): boolean => {
  if (!update) return false;
  return Object.entries(update).some(([key, value]) =>
    key.startsWith('$') && value && typeof value === 'object' ? Object.keys(value).some((p) => GUARDED_PATHS.includes(p)) : GUARDED_PATHS.includes(key)
  );
};
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace'] as const) {
  provisioningJobSchema.pre(op, function () {
    const update = op.includes('Replace') || op === 'replaceOne' ? { status: true } : (this.getUpdate() as Record<string, unknown> | null);
    if (touchesGuardedPath(update)) throw new RegistryIntegrityError('Provisioning job status can only change through save().');
  });
}

export const ProvisioningJob: Model<IProvisioningJob> = model<IProvisioningJob>('ProvisioningJob', provisioningJobSchema);
