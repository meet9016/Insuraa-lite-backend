import { Schema, model, Document, Types, Model } from 'mongoose';

export enum TenantStatus {
  PENDING = 'PENDING',
  CREATING_PROJECT = 'CREATING_PROJECT',
  CONFIGURING_NETWORK = 'CONFIGURING_NETWORK',
  CREATING_DB_USER = 'CREATING_DB_USER',
  CREATING_CLUSTER = 'CREATING_CLUSTER',
  WAITING_FOR_CLUSTER = 'WAITING_FOR_CLUSTER',
  INITIALIZING_MODELS = 'INITIALIZING_MODELS',
  READY = 'READY',
  FAILED = 'FAILED',
}

export interface ITenantClusterInfo {
  provider: string;
  region: string;
  tier: string;
  mongoVersion?: string;
  srvAddress?: string;
}

export interface ITenant extends Document {
  tenantId: string;
  organizationName: string;
  adminUserId: Types.ObjectId;
  adminEmail: string;
  atlasProjectId?: string;
  atlasClusterName?: string;
  dbUsername?: string;
  dbPasswordEncrypted?: string;
  connectionUriEncrypted?: string;
  databaseName?: string;
  status: TenantStatus;
  progress: number;
  statusMessage: string;
  errorMessage?: string;
  clusterInfo?: ITenantClusterInfo;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export const tenantSchema = new Schema<ITenant>(
  {
    tenantId: {
      type: String,
      required: [true, 'Tenant ID is required'],
      unique: true,
      trim: true,
      index: true,
    },
    organizationName: {
      type: String,
      required: [true, 'Organization name is required'],
      trim: true,
    },
    adminUserId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    adminEmail: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    atlasProjectId: {
      type: String,
      trim: true,
    },
    atlasClusterName: {
      type: String,
      trim: true,
    },
    dbUsername: {
      type: String,
      trim: true,
    },
    dbPasswordEncrypted: {
      type: String,
      select: false,
    },
    connectionUriEncrypted: {
      type: String,
      select: false,
    },
    databaseName: {
      type: String,
      trim: true,
    },
    status: {
      type: String,
      enum: Object.values(TenantStatus),
      default: TenantStatus.PENDING,
      index: true,
    },
    progress: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    statusMessage: {
      type: String,
      default: 'Tenant provisioning queued...',
    },
    errorMessage: {
      type: String,
    },
    clusterInfo: {
      provider: { type: String, default: 'AWS' },
      region: { type: String, default: 'AP_SOUTH_1' },
      tier: { type: String, default: 'M0' },
      mongoVersion: { type: String },
      srvAddress: { type: String },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.dbPasswordEncrypted;
        delete ret.connectionUriEncrypted;
        delete ret.__v;
        return ret;
      },
    },
  }
);

export const Tenant: Model<ITenant> = model<ITenant>('Tenant', tenantSchema);

