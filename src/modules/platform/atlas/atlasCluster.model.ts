/**
 * AtlasCluster model (platform collection `atlasclusters`): the one free cluster inside a
 * registered project.
 *
 * Free-first policy: `tier` only accepts M0 and is immutable, so the registry cannot describe
 * a paid cluster or an upgrade. Atlas allows one free cluster per project, so a project has at
 * most one cluster record. Stores the SRV host name only (no user, password or full
 * connection string) plus status and size metadata. The hook checks that the project exists,
 * shares this environment and belongs to the same tenant.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { ALLOWED_CLUSTER_TIERS, CLUSTER_BACKING_PROVIDERS, CLUSTER_CONNECTION_STATUSES, CLUSTER_STATES, ClusterTier, RegistryEnvironment, environmentField, dropVersionKey, requireReference, requireSameTenant, RegistryIntegrityError } from './atlasRegistry.shared.js';

export interface IAtlasCluster {
  _id: Types.ObjectId;
  name: string;
  projectId: Types.ObjectId;
  tenantId?: Types.ObjectId | null;
  environment: RegistryEnvironment;
  tier: ClusterTier;
  backingProvider: (typeof CLUSTER_BACKING_PROVIDERS)[number];
  region: string;
  stateName: (typeof CLUSTER_STATES)[number];
  connectionStatus: (typeof CLUSTER_CONNECTION_STATUSES)[number];
  mongoVersion?: string | null;
  /** SRV host name only, e.g. t000123.abcde.mongodb.net. Never credentials. */
  srvHost?: string | null;
  /** Connection address without credentials, from the cluster's connectionStrings. */
  connectionUri?: string | null;
  metrics: {
    dataSizeBytes?: number | null;
    indexSizeBytes?: number | null;
    collectionCount?: number | null;
    measuredAt?: Date | null;
  };
  lastHealthCheckAt?: Date | null;
  pausedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const atlasClusterSchema = new Schema<IAtlasCluster>(
  {
    // Atlas uses the first 23 characters of a cluster name; Insuraa uses t000123.
    name: { type: String, required: true, immutable: true, match: [/^[a-zA-Z0-9][a-zA-Z0-9-]{0,22}$/, 'name must be letters, digits and dashes (max 23)'] },
    projectId: { type: Schema.Types.ObjectId, ref: 'AtlasProject', required: true, immutable: true },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null, immutable: true },
    environment: environmentField(),
    // No schema defaults on these immutable fields (Mongoose refuses to re-save documents whose
    // immutable paths have defaults); new records get M0/AWS in the pre-validate hook below.
    tier: { type: String, enum: { values: ALLOWED_CLUSTER_TIERS, message: 'only M0 (free) clusters can be registered' }, required: true, immutable: true },
    backingProvider: { type: String, enum: CLUSTER_BACKING_PROVIDERS, required: true, immutable: true },
    region: { type: String, required: true, immutable: true, match: [/^[A-Z][A-Z0-9_]{1,40}$/, 'region must be an Atlas region name such as AP_SOUTH_1'] },
    stateName: { type: String, enum: CLUSTER_STATES, default: 'CREATING' },
    connectionStatus: { type: String, enum: CLUSTER_CONNECTION_STATUSES, default: 'UNKNOWN' },
    mongoVersion: { type: String, default: null, match: /^\d+\.\d+(\.\d+)?$/ },
    srvHost: {
      type: String,
      default: null,
      lowercase: true,
      match: [/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'srvHost must be a host name only (no scheme, user or password)'],
    },
    // Connection address WITHOUT credentials (mongodb://host:port,... or mongodb+srv://host).
    // The worker adds the tenant user's name and decrypted password only in memory.
    connectionUri: {
      type: String,
      default: null,
      maxlength: 500,
      validate: {
        validator: (v: string | null) => v === null || (/^mongodb(\+srv)?:\/\/[^@/\s]+(\/[^@\s]*)?$/.test(v) && !v.includes('@')),
        message: 'connectionUri must be a MongoDB address without user or password',
      },
    },
    metrics: {
      dataSizeBytes: { type: Number, default: null, min: 0 },
      indexSizeBytes: { type: Number, default: null, min: 0 },
      collectionCount: { type: Number, default: null, min: 0 },
      measuredAt: { type: Date, default: null },
    },
    lastHealthCheckAt: { type: Date, default: null },
    pausedAt: { type: Date, default: null },
  },
  { timestamps: true, strict: 'throw', toJSON: { transform: dropVersionKey }, toObject: { transform: dropVersionKey } }
);

// Atlas allows one free cluster per project.
atlasClusterSchema.index({ projectId: 1 }, { unique: true });
// One cluster per tenant.
atlasClusterSchema.index({ tenantId: 1 }, { unique: true, partialFilterExpression: { tenantId: { $type: 'objectId' } } });
// Health checks: clusters of this environment by connection status.
atlasClusterSchema.index({ environment: 1, connectionStatus: 1 });

atlasClusterSchema.pre('validate', async function () {
  if (this.isNew) {
    if (this.tier === undefined) this.tier = 'M0';
    if (this.backingProvider === undefined) this.backingProvider = 'AWS';
  }
  if (this.isNew || this.isModified('projectId')) {
    const project = await requireReference('AtlasProject', this.projectId, this.environment, 'Project', this.$session());
    requireSameTenant(project.tenantId, this.tenantId, 'Project');
  }
});

// Free-first: a query update may never touch the tier (changing it on a document already
// fails: immutable + strict 'throw').
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace'] as const) {
  atlasClusterSchema.pre(op, function () {
    const update = (this.getUpdate() ?? {}) as Record<string, unknown>;
    const touchesTier =
      op.includes('eplace') ||
      'tier' in update ||
      Object.entries(update).some(([k, v]) => k.startsWith('$') && v && typeof v === 'object' && 'tier' in (v as object));
    if (touchesTier) throw new RegistryIntegrityError('Cluster tier cannot be changed: only M0 is allowed.');
  });
}

export const AtlasCluster: Model<IAtlasCluster> = model<IAtlasCluster>('AtlasCluster', atlasClusterSchema);
