/**
 * AtlasOrganization model (platform collection `atlasorganizations`): one Atlas organization
 * that Insuraa may provision tenant projects into, for one environment.
 *
 * Holds the organization ID, name, status, project capacity counters and the service account's
 * client ID (not a secret). The service-account SECRET is never stored here: `credentialId`
 * points to an encrypted Credential (H3) whose owner is `atlasOrg:<this _id>` and whose purpose
 * is `atlas-service-account-secret`; the hook checks that link. Protected organizations (the
 * pre-existing personal one) are refused. Written through atlasRegistry.service.ts.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { PROTECTED_ATLAS_ORG_IDS } from '../../../config/env.schema.js';
import { ATLAS_ID, ORGANIZATION_STATUSES, RegistryEnvironment, environmentField, dropVersionKey, requireReference, RegistryIntegrityError } from './atlasRegistry.shared.js';

export interface IAtlasOrganization {
  _id: Types.ObjectId;
  atlasOrgId: string;
  name: string;
  environment: RegistryEnvironment;
  status: (typeof ORGANIZATION_STATUSES)[number];
  /** Projects currently registered in this organization (Atlas allows 250). */
  projectCount: number;
  /** Stop placing new tenants here at this many projects. */
  projectSoftLimit: number;
  serviceAccountClientId?: string | null;
  /** Encrypted service-account secret (Credential, purpose atlas-service-account-secret). */
  credentialId?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Credential owner id used for an organization's service-account secret. */
export const organizationCredentialOwner = (organizationId: Types.ObjectId | string): string => `atlasOrg:${organizationId.toString()}`;

const atlasOrganizationSchema = new Schema<IAtlasOrganization>(
  {
    atlasOrgId: {
      type: String,
      required: true,
      immutable: true,
      match: [ATLAS_ID, 'atlasOrgId must be a 24-character hexadecimal Atlas organization ID'],
      validate: { validator: (v: string) => !PROTECTED_ATLAS_ORG_IDS.includes(v), message: 'this Atlas organization is protected and cannot be registered' },
    },
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 64 },
    environment: environmentField(),
    status: { type: String, enum: ORGANIZATION_STATUSES, default: 'ACTIVE' },
    projectCount: { type: Number, default: 0, min: 0, max: 250 },
    projectSoftLimit: { type: Number, default: 230, min: 1, max: 250 },
    serviceAccountClientId: { type: String, default: null, match: [/^mdb_sa_id_\S+$/, 'serviceAccountClientId must start with mdb_sa_id_'] },
    credentialId: { type: Schema.Types.ObjectId, ref: 'Credential', default: null },
  },
  { timestamps: true, strict: 'throw', toJSON: { transform: dropVersionKey }, toObject: { transform: dropVersionKey } }
);

// Each Atlas organization is registered once.
atlasOrganizationSchema.index({ atlasOrgId: 1 }, { unique: true });
// Allocation: active organizations of this environment.
atlasOrganizationSchema.index({ environment: 1, status: 1 });

atlasOrganizationSchema.pre('validate', async function () {
  if (this.isModified('credentialId') && this.credentialId) {
    const credential = await requireReference('Credential', this.credentialId, this.environment, 'Credential', this.$session());
    if (credential.purpose !== 'atlas-service-account-secret' || credential.ownerId !== organizationCredentialOwner(this._id)) {
      throw new RegistryIntegrityError('Credential does not belong to this organization.');
    }
  }
});

export const AtlasOrganization: Model<IAtlasOrganization> = model<IAtlasOrganization>('AtlasOrganization', atlasOrganizationSchema);
