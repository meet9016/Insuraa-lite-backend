/**
 * Step 9 — SAVE_MAPPING
 * Writes on the client record which organization, project, cluster, database, database user and
 * (encrypted) credential belong to it. Requests use this to find the client's database.
 */
import { Credential } from '../../../credentials/credential.model.js';
import { Tenant } from '../../../tenants/tenant.model.js';
import { ProvisioningError } from '../errors.js';
import { DONE, JobDoc, provisioningNames, StepResult } from '../helpers.js';

export async function saveMapping(job: JobDoc): Promise<StepResult> {
  const names = provisioningNames(job.tenantId);
  const credential = await Credential.findOne({ ownerId: job.tenantId.toString(), purpose: 'tenant-db-password' }).select('_id').lean();
  const tenant = await Tenant.findById(job.tenantId);
  if (!tenant || !credential) throw new ProvisioningError('TENANT_MISSING', false);
  // Targeted update, not tenant.save(): a client created before the lifecycle existed has no
  // lifecycle.state yet, and a full save would fail validation (TenantLifecycleService stores it on its first move).
  await Tenant.updateOne(
    { _id: tenant._id },
    {
      $set: {
        'infra.organizationId': job.organizationId ?? null,
        'infra.projectId': job.projectId ?? null,
        'infra.clusterId': job.clusterId ?? null,
        'infra.databaseName': names.databaseName,
        'infra.databaseUser': names.databaseUser,
        'infra.credentialId': credential._id,
        'infra.lastJobId': job._id,
      },
    }
  );
  return DONE;
}
