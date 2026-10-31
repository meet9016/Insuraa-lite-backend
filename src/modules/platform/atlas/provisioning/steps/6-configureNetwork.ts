/**
 * Step 6 — CONFIGURE_NETWORK
 * Allows ONLY the backend's own IP address(es) from ATLAS_TENANT_ACCESS_CIDRS (each a.b.c.d/32)
 * to reach the client's cluster. 0.0.0.0/0 and wider ranges are refused by the Atlas client.
 * Atlas needs about a minute to apply this; the next steps retry until then.
 */
import { env } from '../../../../../config/env.js';
import { AtlasProject } from '../../atlasProject.model.js';
import { ProvisioningError } from '../errors.js';
import { configuredClient, DONE, JobDoc, StepResult } from '../helpers.js';

export async function configureNetwork(job: JobDoc): Promise<StepResult> {
  const project = await AtlasProject.findById(job.projectId).lean();
  if (!project?.atlasProjectId) throw new ProvisioningError('PROJECT_MISSING', false);
  if (env.ATLAS_TENANT_ACCESS_CIDRS.length === 0) throw new ProvisioningError('NETWORK_ACCESS_NOT_CONFIGURED', false);
  const { client } = await configuredClient(project.organizationId);
  await client.addAccessListEntries(project.atlasProjectId, env.ATLAS_TENANT_ACCESS_CIDRS, `insuraa-backend-${env.APP_ENV}`);
  return DONE;
}
