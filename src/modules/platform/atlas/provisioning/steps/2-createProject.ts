/**
 * Step 2 — CREATE_PROJECT
 * Creates the client's Atlas project "insuraa-<env>-<clientId>", tagged insuraaTenant/insuraaEnv.
 *
 * 1. Look for it in the organization's project list (an earlier attempt may have created it).
 * 2. Not there: create it.
 * 3. Save the Atlas project ID IMMEDIATELY (so it can never be orphaned).
 * 4. Then check on Atlas that it really is ours (organization, name, tags).
 *    Not ours -> PROJECT_OWNERSHIP_UNVERIFIED (needs review); nothing is created inside it.
 */
import { env } from '../../../../../config/env.js';
import { AtlasApiError } from '../../atlasClient.js';
import { AtlasProject } from '../../atlasProject.model.js';
import { ProvisioningError } from '../errors.js';
import { configuredClient, DONE, JobDoc, projectOwnership, provisioningNames, StepResult } from '../helpers.js';

export async function createProject(job: JobDoc): Promise<StepResult> {
  const names = provisioningNames(job.tenantId);
  const tenantId = job.tenantId.toString();
  const { client, atlasOrgId } = await configuredClient(job.organizationId);

  let project = await AtlasProject.findOne({ tenantId: job.tenantId });
  if (!project) project = await AtlasProject.create({ name: names.projectName, organizationId: job.organizationId!, tenantId: job.tenantId, status: 'CREATING' });
  if (String(project.organizationId) !== String(job.organizationId)) throw new ProvisioningError('ORGANIZATION_MISMATCH', false);
  job.projectId = project._id;
  await job.save();

  if (!project.atlasProjectId) {
    // Real Atlas refuses by-name lookups of projects that don't exist yet (401), so we list the org's projects.
    let info = await client.findProjectInOrganization(atlasOrgId, names.projectName);
    let createdNow = false;
    if (!info) {
      try {
        info = await client.createProject({ orgId: atlasOrgId, name: names.projectName, tags: { insuraaTenant: tenantId, insuraaEnv: env.APP_ENV } });
        createdNow = true;
      } catch (e) {
        if (!(e instanceof AtlasApiError && e.code === 'ATLAS_CONFLICT')) throw e;
        info = await client.findProjectInOrganization(atlasOrgId, names.projectName);
        // The name is taken by a project this service account can't see: never touch it.
        if (!info) throw new ProvisioningError('PROJECT_NAME_CONFLICT', false);
      }
    }
    if (!info) throw new ProvisioningError('PROJECT_LOOKUP_FAILED', true);
    if (info.orgId !== atlasOrgId) throw new ProvisioningError('PROJECT_NAME_CONFLICT', false);
    project.atlasProjectId = info.id;
    if (createdNow) project.createdByInsuraa = true; // proof of creation (lets cleanup delete it)
    await project.save();
  }

  // Ownership check, now that the ID is safely recorded.
  const current = await client.getProject(project.atlasProjectId!);
  if (!current) throw new ProvisioningError('PROJECT_MISSING', false);
  const owner = projectOwnership(current, { atlasOrgId, tenantId });
  if (!owner.orgMatches || !owner.nameMatches || !owner.tagMatches) {
    project.status = 'FAILED';
    await project.save();
    throw new ProvisioningError('PROJECT_OWNERSHIP_UNVERIFIED', false);
  }
  project.status = 'READY';
  project.ownershipVerifiedAt = new Date();
  await project.save();
  return DONE;
}
