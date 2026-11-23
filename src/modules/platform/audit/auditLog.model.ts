/**
 * AuditLog model (platform collection `auditlogs`): an append-only record of infrastructure
 * actions (who did what to which registry resource, in which environment, when).
 *
 * - metadata is passed through sanitizeAuditMetadata() on every save, so passwords, tokens,
 *   keys, connection strings and decrypted credentials are replaced by [REDACTED]; `redacted`
 *   records that this happened.
 * - Append-only: saving an existing entry, and update/replace/delete queries, are refused.
 * Written through audit.service.ts.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { RegistryEnvironment, environmentField, dropVersionKey, RegistryIntegrityError } from '../atlas/atlasRegistry.shared.js';
import { sanitizeAuditMetadata } from './auditRedaction.js';

export const AUDIT_ACTOR_TYPES = ['user', 'system', 'worker', 'customer'] as const;
export const AUDIT_RESOURCE_TYPES = [
  'AtlasOrganization',
  'AtlasProject',
  'AtlasCluster',
  'ProvisioningJob',
  'Tenant',
  'Credential',
  'User',
  'Registration',
  'ExtractionJob',
  'Membership',
  'Invitation',
  'Session',
  'Customer',
  'Policy',
  'Claim',
  'StaffProfile',
  'Commission',
  'CommissionPayment',
  'FamilyGroup',
  'FollowUp',
  'InsurerGroup',
  'CatalogInsurer',
  'InsuranceType',
  'InsuranceCompany',
  'PortalLink',
  'ClientNote',
  'CustomerAccount',
  'CustomerLink',
  'CustomerInvitation',
] as const;

export interface IAuditLog {
  _id: Types.ObjectId;
  actor: { kind: (typeof AUDIT_ACTOR_TYPES)[number]; id?: string | null };
  /** Dotted lower-case name, e.g. atlas.organization.registered */
  action: string;
  resourceType: (typeof AUDIT_RESOURCE_TYPES)[number];
  resourceId: string;
  environment: RegistryEnvironment;
  at: Date;
  metadata: Record<string, unknown>;
  redacted: boolean;
}

const auditLogSchema = new Schema<IAuditLog>(
  {
    actor: {
      kind: { type: String, enum: AUDIT_ACTOR_TYPES, required: true },
      id: { type: String, default: null, match: /^[A-Za-z0-9:._-]{1,128}$/ },
    },
    action: { type: String, required: true, match: [/^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9_]*){1,4}$/, 'action must look like atlas.project.created'] },
    resourceType: { type: String, enum: AUDIT_RESOURCE_TYPES, required: true },
    resourceId: { type: String, required: true, match: /^[A-Za-z0-9:_-]{1,128}$/ },
    environment: environmentField(),
    at: { type: Date, default: () => new Date(), immutable: true },
    metadata: { type: Schema.Types.Mixed, default: () => ({}) },
    redacted: { type: Boolean, default: false },
  },
  { strict: 'throw', minimize: false, toJSON: { transform: dropVersionKey }, toObject: { transform: dropVersionKey } }
);

// History of one resource.
auditLogSchema.index({ resourceType: 1, resourceId: 1, at: -1 });
// Recent activity per environment.
auditLogSchema.index({ environment: 1, at: -1 });

auditLogSchema.pre('validate', function () {
  if (!this.isNew) throw new RegistryIntegrityError('Audit log entries cannot be changed.');
  const { metadata, redacted } = sanitizeAuditMetadata(this.metadata);
  this.metadata = metadata;
  this.redacted = this.redacted || redacted;
});

for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete'] as const) {
  auditLogSchema.pre(op, function () {
    throw new RegistryIntegrityError('Audit log entries are append-only.');
  });
}

export const AuditLog: Model<IAuditLog> = model<IAuditLog>('AuditLog', auditLogSchema);
