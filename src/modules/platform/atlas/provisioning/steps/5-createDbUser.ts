/**
 * Step 5 — CREATE_DB_USER
 * Creates the client's database user "t_<clientId>" with readWrite on ITS database only
 * (insuraa_<clientId>), usable on its cluster only.
 * The random password is encrypted and stored FIRST, so a crash can't lose it.
 * User already exists (earlier attempt) -> its password is set to the stored one.
 */
import crypto from 'node:crypto';
import * as CredentialService from '../../../credentials/credential.service.js';
import { AtlasApiError } from '../../atlasClient.js';
import { AtlasProject } from '../../atlasProject.model.js';
import { ProvisioningError } from '../errors.js';
import { configuredClient, DONE, JobDoc, provisioningNames, StepResult } from '../helpers.js';

export async function createDbUser(job: JobDoc): Promise<StepResult> {
  const names = provisioningNames(job.tenantId);
  const project = await AtlasProject.findById(job.projectId).lean();
  if (!project?.atlasProjectId) throw new ProvisioningError('PROJECT_MISSING', false);
  const { client } = await configuredClient(project.organizationId);

  const ownerId = job.tenantId.toString();
  let password = await CredentialService.reveal({ ownerId, purpose: 'tenant-db-password' });
  if (!password) {
    password = crypto.randomBytes(32).toString('base64url');
    await CredentialService.store({ ownerId, purpose: 'tenant-db-password' }, password);
  }

  try {
    await client.createDatabaseUser(project.atlasProjectId, { username: names.databaseUser, password, databaseName: names.databaseName, clusterName: names.clusterName });
  } catch (e) {
    if (!(e instanceof AtlasApiError && e.code === 'ATLAS_CONFLICT')) throw e;
    await client.updateDatabaseUserPassword(project.atlasProjectId, names.databaseUser, password);
  }
  return DONE;
}
