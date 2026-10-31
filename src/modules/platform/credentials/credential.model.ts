/**
 * Credential model (platform collection `credentials`): one encrypted secret per owner and
 * purpose, e.g. a tenant's database password or an Atlas organization's service-account secret.
 *
 * Holds ONLY the AES-256-GCM output from core/crypto/credentialCipher.ts (key version, IV, tag,
 * ciphertext). There is no plaintext field, and the schema is strict ('throw'), so saving any
 * other field (for example `password` or `plaintext`) fails instead of being stored.
 * toJSON/toObject strip the encrypted fields, so a document sent to a client or a log by
 * mistake shows only metadata. Read and written only through credential.service.ts.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { CREDENTIAL_PURPOSES, CredentialPurpose } from '../../../core/crypto/credentialCipher.js';

export interface ICredential {
  _id: Types.ObjectId;
  /** Tenant id for tenant credentials; Atlas organization record id for organization secrets. */
  ownerId: string;
  purpose: CredentialPurpose;
  keyVersion: number;
  iv: string;
  tag: string;
  ciphertext: string;
  rotatedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const hideEncryptedFields = (_doc: unknown, ret: Record<string, unknown>) => {
  delete ret.iv;
  delete ret.tag;
  delete ret.ciphertext;
  delete ret.__v;
  return ret;
};

const credentialSchema = new Schema<ICredential>(
  {
    ownerId: { type: String, required: true, immutable: true, match: /^[A-Za-z0-9:_-]{1,128}$/ },
    purpose: { type: String, enum: CREDENTIAL_PURPOSES, required: true, immutable: true },
    keyVersion: { type: Number, required: true, min: 1 },
    iv: { type: String, required: true },
    tag: { type: String, required: true },
    ciphertext: { type: String, required: true },
    rotatedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    strict: 'throw',
    toJSON: { transform: hideEncryptedFields },
    toObject: { transform: hideEncryptedFields },
  }
);

// One secret per owner and purpose.
credentialSchema.index({ ownerId: 1, purpose: 1 }, { unique: true });
// Rotation job: find records still on an old key version.
credentialSchema.index({ keyVersion: 1 });

export const Credential: Model<ICredential> = model<ICredential>('Credential', credentialSchema);
