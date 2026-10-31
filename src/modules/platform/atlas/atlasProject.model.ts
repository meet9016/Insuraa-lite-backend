/**
 * AtlasProject model (platform collection `atlasprojects`): one Atlas project in a registered
 * organization. Tenant projects hold exactly one tenant (`tenantId`); a tenant has at most one
 * project. The hook checks that the organization and tenant exist and share this environment.
 * Written by the provisioning worker; no Atlas call happens here.
 *
 * Ownership: `createdByInsuraa` is set when Insuraa's own create request returned this project's ID
 * (saved immediately, before any other check), so a project can never be left unrecorded.
 * `ownershipVerifiedAt` is set once Atlas confirms organization, name and the insuraaTenant tag.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { ATLAS_ID, PROJECT_STATUSES, RegistryEnvironment, environmentField, dropVersionKey, requireReference } from './atlasRegistry.shared.js';

export interface IAtlasProject {
  _id: Types.ObjectId;
  /** Atlas project (group) ID; null until Atlas has created it. */
  atlasProjectId?: string | null;
  name: string;
  organizationId: Types.ObjectId;
  tenantId?: Types.ObjectId | null;
  environment: RegistryEnvironment;
  status: (typeof PROJECT_STATUSES)[number];
  /** True when Insuraa's create request returned this project (proof of creation). */
  createdByInsuraa: boolean;
  /** When Atlas last confirmed organization, name and tenant tag. */
  ownershipVerifiedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const atlasProjectSchema = new Schema<IAtlasProject>(
  {
    atlasProjectId: { type: String, default: null, match: [ATLAS_ID, 'atlasProjectId must be a 24-character hexadecimal Atlas project ID'] },
    // Atlas project names: up to 64 characters; Insuraa uses insuraa-<env>-t000123.
    name: { type: String, required: true, immutable: true, match: [/^[a-z0-9][a-z0-9-]{0,63}$/, 'name must be lowercase letters, digits and dashes (max 64)'] },
    organizationId: { type: Schema.Types.ObjectId, ref: 'AtlasOrganization', required: true, immutable: true },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null, immutable: true },
    environment: environmentField(),
    status: { type: String, enum: PROJECT_STATUSES, default: 'CREATING' },
    createdByInsuraa: { type: Boolean, default: false },
    ownershipVerifiedAt: { type: Date, default: null },
  },
  { timestamps: true, strict: 'throw', toJSON: { transform: dropVersionKey }, toObject: { transform: dropVersionKey } }
);

// Each Atlas project is registered once (once Atlas has assigned its ID).
atlasProjectSchema.index({ atlasProjectId: 1 }, { unique: true, partialFilterExpression: { atlasProjectId: { $type: 'string' } } });
// Atlas requires unique project names within an organization.
atlasProjectSchema.index({ organizationId: 1, name: 1 }, { unique: true });
// One project per tenant.
atlasProjectSchema.index({ tenantId: 1 }, { unique: true, partialFilterExpression: { tenantId: { $type: 'objectId' } } });

atlasProjectSchema.pre('validate', async function () {
  const session = this.$session();
  if (this.isNew || this.isModified('organizationId')) {
    await requireReference('AtlasOrganization', this.organizationId, this.environment, 'Organization', session);
  }
  if ((this.isNew || this.isModified('tenantId')) && this.tenantId) {
    await requireReference('Tenant', this.tenantId, this.environment, 'Tenant', session);
  }
});

export const AtlasProject: Model<IAtlasProject> = model<IAtlasProject>('AtlasProject', atlasProjectSchema);
