/**
 * Removes ONE client's Atlas resources, step by step. Shared by:
 *   - cleanup of a failed provisioning job (cleanup.ts), and
 *   - permanent deletion of a client confirmed by a Super Admin (tenants/tenantDeletion.service.ts).
 *
 *   VERIFY_OWNERSHIP     Atlas confirms organization + name + (insuraaTenant tag OR Insuraa created it).
 *                        A project Atlas no longer has (also when its by-ID lookup is refused with
 *                        401/403 and the organization's list doesn't show it) -> CLEAR_REGISTRY.
 *                        Otherwise stop: CLEANUP_OWNERSHIP_UNVERIFIED, nothing deleted.
 *   DELETE_DB_USER
 *   DELETE_CLUSTER       Atlas deletes clusters slowly, so...
 *   WAIT_CLUSTER_DELETED ...check again on each poll until it is gone ('wait')
 *   DELETE_PROJECT       only after the cluster is gone
 *   CLEAR_REGISTRY       remove Insuraa's project/cluster records, give back the project slot
 *                        (at most once per reservation, see releaseJobSlot), forget the database
 *                        password, unlink the client, close its connection. Safe to run again.
 *
 * Only the project registered for THIS client (AtlasProject.tenantId) is ever touched. The caller
 * stores the current step (setStep) so an interrupted removal continues where it stopped, and runs
 * it again after 'wait'. Errors are thrown for the caller to retry or report.
 */
import { Types } from 'mongoose';
import { tenantConnections } from '../../../../core/db/tenantConnections.js';
import * as CredentialService from '../../credentials/credential.service.js';
import { Tenant } from '../../tenants/tenant.model.js';
import { AtlasApiError, AtlasClient, AtlasProjectInfo } from '../atlasClient.js';
import { AtlasProject } from '../atlasProject.model.js';
import { AtlasCluster } from '../atlasCluster.model.js';
import { ProvisioningError } from './errors.js';
import { configuredClient, ignoreMissing, projectOwnership, provisioningNames, releaseTenantSlots } from './helpers.js';

export const REMOVAL_STEPS = ['VERIFY_OWNERSHIP', 'DELETE_DB_USER', 'DELETE_CLUSTER', 'WAIT_CLUSTER_DELETED', 'DELETE_PROJECT', 'CLEAR_REGISTRY'] as const;
export type RemovalStep = (typeof REMOVAL_STEPS)[number];

export interface RemovalOptions {
  tenantId: Types.ObjectId;
  step: RemovalStep;
  setStep: (step: RemovalStep) => Promise<void>;
  stillOwner: () => Promise<boolean>;
  /** Stop with CLEANUP_TIMEOUT when the removal has run longer than this. */
  startedAt: Date;
  timeoutMs: number;
  /** Permanent deletion: also unlink a client whose workspace was READY. */
  includeReadyClient: boolean;
}

/**
 * The project as Atlas sees it, or null when Atlas no longer has it in this organization.
 * Real Atlas often answers GET /groups/:id for a project that was already deleted (e.g. by hand in
 * the Atlas UI) with 401/403 instead of 404, which used to stop every deletion at step 1 with
 * ATLAS_FORBIDDEN. On 401/403 the organization's project list decides: not listed = gone; listed =
 * its details are used for the ownership check. If the listing is refused too (real permission or
 * API access-list problem), the original error is thrown, with Atlas's reason kept.
 */
async function lookUpProject(atlas: { client: AtlasClient; atlasOrgId: string }, atlasProjectId: string): Promise<AtlasProjectInfo | null> {
  try {
    return await atlas.client.getProject(atlasProjectId);
  } catch (e) {
    if (!(e instanceof AtlasApiError && (e.code === 'ATLAS_FORBIDDEN' || e.code === 'ATLAS_UNAUTHORIZED'))) throw e;
    try {
      return await atlas.client.findProjectInOrganizationById(atlas.atlasOrgId, atlasProjectId);
    } catch {
      throw e;
    }
  }
}

/** 'done' = Atlas and Insuraa's records are clear; 'wait' = Atlas is still deleting; 'lost' = lease lost. */
export async function removeAtlasResources(o: RemovalOptions): Promise<'done' | 'wait' | 'lost'> {
  const names = provisioningNames(o.tenantId);
  const tenantId = o.tenantId.toString();
  const project = await AtlasProject.findOne({ tenantId: o.tenantId });
  const atlasProjectId = project?.atlasProjectId ?? null;
  const atlas = atlasProjectId ? await configuredClient(project!.organizationId) : null;
  let step = o.step;
  const go = async (next: RemovalStep) => {
    step = next;
    await o.setStep(next);
  };

  for (;;) {
    if (!(await o.stillOwner())) return 'lost';
    if (Date.now() - o.startedAt.getTime() > o.timeoutMs) throw new ProvisioningError('CLEANUP_TIMEOUT', false);

    // Nothing was ever created (or recorded) in Atlas: only Insuraa's records are cleared.
    if (!atlas || !atlasProjectId) {
      if (step !== 'CLEAR_REGISTRY') await go('CLEAR_REGISTRY');
      break;
    }
    if (step === 'VERIFY_OWNERSHIP') {
      const info = await lookUpProject(atlas, atlasProjectId);
      if (!info) {
        await go('CLEAR_REGISTRY'); // already gone
        continue;
      }
      const owner = projectOwnership(info, { atlasOrgId: atlas.atlasOrgId, tenantId });
      if (!owner.orgMatches || !owner.nameMatches || !(owner.tagMatches || project!.createdByInsuraa)) throw new ProvisioningError('CLEANUP_OWNERSHIP_UNVERIFIED', false);
      await go('DELETE_DB_USER');
    } else if (step === 'DELETE_DB_USER') {
      await atlas.client.deleteDatabaseUser(atlasProjectId, names.databaseUser).catch(ignoreMissing);
      await go('DELETE_CLUSTER');
    } else if (step === 'DELETE_CLUSTER') {
      const cluster = await atlas.client.getCluster(atlasProjectId, names.clusterName);
      if (cluster && cluster.stateName !== 'DELETING') await atlas.client.deleteCluster(atlasProjectId, names.clusterName).catch(ignoreMissing);
      await go('WAIT_CLUSTER_DELETED');
    } else if (step === 'WAIT_CLUSTER_DELETED') {
      if (await atlas.client.getCluster(atlasProjectId, names.clusterName)) return 'wait';
      await go('DELETE_PROJECT');
    } else if (step === 'DELETE_PROJECT') {
      try {
        await atlas.client.deleteProject(atlasProjectId);
      } catch (e) {
        if (e instanceof AtlasApiError && e.code === 'ATLAS_CONFLICT') {
          // Atlas still holds a cluster in this project: wait for it, then try again.
          await go('WAIT_CLUSTER_DELETED');
          return 'wait';
        }
        ignoreMissing(e);
      }
      await go('CLEAR_REGISTRY');
    } else {
      break; // CLEAR_REGISTRY
    }
  }

  // CLEAR_REGISTRY: Atlas has nothing left for this client; remove Insuraa's records.
  if (project) {
    await AtlasCluster.deleteMany({ projectId: project._id, tenantId: o.tenantId });
    await AtlasProject.deleteOne({ _id: project._id, tenantId: o.tenantId });
  }
  await releaseTenantSlots(o.tenantId);
  await CredentialService.remove({ ownerId: tenantId, purpose: 'tenant-db-password' });
  const unlink = { 'infra.organizationId': null, 'infra.projectId': null, 'infra.clusterId': null, 'infra.databaseName': null, 'infra.databaseUser': null, 'infra.credentialId': null };
  if (o.includeReadyClient) {
    await Tenant.updateOne({ _id: o.tenantId, 'infra.status': 'READY' }, { $set: { 'infra.status': 'NOT_STARTED', 'infra.readyAt': null } });
    await Tenant.updateOne({ _id: o.tenantId }, { $set: unlink });
  } else {
    await Tenant.updateOne({ _id: o.tenantId, 'infra.status': { $ne: 'READY' } }, { $set: unlink });
  }
  await tenantConnections.evict(tenantId);
  return 'done';
}
