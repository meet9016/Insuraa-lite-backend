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
  tenant.infra.organizationId = job.organizationId ?? null;
  tenant.infra.projectId = job.projectId ?? null;
  tenant.infra.clusterId = job.clusterId ?? null;
  tenant.infra.databaseName = names.databaseName;
  tenant.infra.databaseUser = names.databaseUser;
  tenant.infra.credentialId = credential._id;
  tenant.infra.lastJobId = job._id;
  await tenant.save();
  return DONE;
}
