/**
 * Registry operations on the platform database. No Atlas API calls and no infrastructure:
 * these only record what exists or what should happen.
 *
 * - registerOrganization(): records an Atlas organization for the running environment and, when
 *   given, stores its service-account secret through CredentialService (H3 encryption) and links
 *   it. If any step fails, what was written is removed again. Audited without the secret.
 * - revealOrganizationSecret(): decrypts that secret in memory for server-side use.
 * - openProvisioningJob(): idempotent job creation. The same idempotency key returns the same
 *   job; a second active job of the same type for a tenant is refused.
 * Inputs come from server code (Super Admin services, the worker), never directly from a
 * browser: ids are looked up here, not trusted.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { CredentialService } from '../credentials/credential.service.js';
import { Credential } from '../credentials/credential.model.js';
import { AuditService } from '../audit/audit.service.js';
import { IAuditLog } from '../audit/auditLog.model.js';
import { AtlasOrganization, IAtlasOrganization, organizationCredentialOwner } from './atlasOrganization.model.js';
import { ProvisioningJob, IProvisioningJob } from './provisioningJob.model.js';
import { RegistryIntegrityError } from './atlasRegistry.shared.js';

export interface RegisterOrganizationInput {
  atlasOrgId: string;
  name: string;
  serviceAccountClientId?: string;
  /** Plaintext secret; encrypted immediately and never stored or logged as-is. */
  serviceAccountSecret?: string;
  projectSoftLimit?: number;
}

const isDuplicateKey = (error: unknown, field?: string): boolean => {
  const e = error as { code?: number; keyPattern?: Record<string, unknown> };
  return e?.code === 11000 && (!field || Boolean(e.keyPattern && field in e.keyPattern));
};

export class AtlasRegistryService {
  static async registerOrganization(input: RegisterOrganizationInput, actor: IAuditLog['actor']): Promise<IAtlasOrganization> {
    let organization;
    try {
      organization = await AtlasOrganization.create({
        atlasOrgId: input.atlasOrgId,
        name: input.name,
        serviceAccountClientId: input.serviceAccountClientId ?? null,
        ...(input.projectSoftLimit ? { projectSoftLimit: input.projectSoftLimit } : {}),
      });
    } catch (error) {
      if (isDuplicateKey(error, 'atlasOrgId')) throw new RegistryIntegrityError('This Atlas organization is already registered.');
      throw error;
    }

    const credentialContext = { ownerId: organizationCredentialOwner(organization._id), purpose: 'atlas-service-account-secret' as const };
    try {
      if (input.serviceAccountSecret) {
        const stored = await CredentialService.store(credentialContext, input.serviceAccountSecret);
        organization.credentialId = stored.id;
        await organization.save();
      }
      await AuditService.record({
        actor,
        action: 'atlas.organization.registered',
        resourceType: 'AtlasOrganization',
        resourceId: organization._id.toString(),
        metadata: { atlasOrgId: organization.atlasOrgId, name: organization.name, serviceAccountLinked: Boolean(input.serviceAccountSecret) },
      });
    } catch (error) {
      // Undo the partial registration; never leave an orphaned secret or organization behind.
      await CredentialService.remove(credentialContext).catch(() => undefined);
      await AtlasOrganization.deleteOne({ _id: organization._id }).catch(() => undefined);
      throw error;
    }
    return organization.toObject() as IAtlasOrganization;
  }

  /** Decrypts an organization's service-account secret for server-side use. Never log the result. */
  static async revealOrganizationSecret(organizationId: Types.ObjectId | string): Promise<string | null> {
    const organization = await AtlasOrganization.findById(organizationId).select('credentialId').lean();
    if (!organization?.credentialId) return null;
    const credential = await Credential.findById(organization.credentialId).select('ownerId purpose').lean();
    const ownerId = organizationCredentialOwner(organizationId);
    if (!credential || credential.ownerId !== ownerId || credential.purpose !== 'atlas-service-account-secret') {
      throw new RegistryIntegrityError('Organization credential link is invalid.');
    }
    return CredentialService.reveal({ ownerId, purpose: 'atlas-service-account-secret' });
  }

  /**
   * Opens a job, or returns the one already created for this idempotency key.
   * Throws if the tenant already has a different active job of the same type.
   */
  static async openProvisioningJob(input: {
    tenantId: Types.ObjectId;
    type: IProvisioningJob['type'];
    idempotencyKey: string;
  }): Promise<{ job: IProvisioningJob; created: boolean }> {
    const existing = await ProvisioningJob.findOne({ environment: env.APP_ENV, idempotencyKey: input.idempotencyKey }).lean();
    if (existing) {
      if (!existing.tenantId.equals(input.tenantId) || existing.type !== input.type) {
        throw new RegistryIntegrityError('Idempotency key was already used for a different request.');
      }
      return { job: existing, created: false };
    }
    try {
      const job = await ProvisioningJob.create({ tenantId: input.tenantId, type: input.type, idempotencyKey: input.idempotencyKey });
      return { job: job.toObject() as IProvisioningJob, created: true };
    } catch (error) {
      if (isDuplicateKey(error, 'idempotencyKey')) {
        // Lost a race with the same request: return the winner.
        return AtlasRegistryService.openProvisioningJob(input);
      }
      if (isDuplicateKey(error, 'activeSlot')) throw new RegistryIntegrityError('This tenant already has an active job of this type.');
      throw error;
    }
  }
}
