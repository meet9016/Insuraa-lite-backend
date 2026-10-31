/**
 * Step 3 — CREATE_CLUSTER
 * Asks Atlas for ONE free M0 cluster "insuraa-tenant" in PROVISIONING_REGION (AWS Mumbai by default).
 * The Atlas client refuses any other tier, so a paid cluster can never be requested.
 * Already exists (earlier attempt) -> nothing to do.
 */
import { env } from '../../../../../config/env.js';
import { AtlasApiError } from '../../atlasClient.js';
import { AtlasProject } from '../../atlasProject.model.js';
import { AtlasCluster } from '../../atlasCluster.model.js';
import { ProvisioningError } from '../errors.js';
import { configuredClient, DONE, JobDoc, provisioningNames, StepResult } from '../helpers.js';

export async function createCluster(job: JobDoc): Promise<StepResult> {
  const names = provisioningNames(job.tenantId);
  const project = await AtlasProject.findById(job.projectId).lean();
  if (!project?.atlasProjectId || project.status !== 'READY') throw new ProvisioningError('PROJECT_MISSING', false);
  const { client } = await configuredClient(project.organizationId);

  let cluster = await AtlasCluster.findOne({ projectId: project._id });
  if (!cluster) cluster = await AtlasCluster.create({ name: names.clusterName, projectId: project._id, tenantId: job.tenantId, region: env.PROVISIONING_REGION });
  job.clusterId = cluster._id;
  await job.save();

  if (!(await client.getCluster(project.atlasProjectId, names.clusterName))) {
    try {
      await client.createFreeCluster(project.atlasProjectId, { name: names.clusterName, regionName: env.PROVISIONING_REGION, backingProviderName: 'AWS' });
    } catch (e) {
      if (!(e instanceof AtlasApiError && e.code === 'ATLAS_CONFLICT')) throw e; // created meanwhile: fine
    }
  }
  return DONE;
}
