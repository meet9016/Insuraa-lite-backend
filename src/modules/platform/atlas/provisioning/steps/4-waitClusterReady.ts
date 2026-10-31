/**
 * Step 4 — WAIT_CLUSTER_READY
 * Checks the cluster until Atlas reports IDLE (usually 3–10 minutes; gives up after 45).
 * While waiting, the job is released and checked again on the next worker poll.
 * When ready, stores the cluster address (WITHOUT credentials) and its MongoDB version.
 * A cluster that is not M0 stops the job (UNEXPECTED_CLUSTER_TIER).
 */
import { env } from '../../../../../config/env.js';
import { AtlasProject } from '../../atlasProject.model.js';
import { AtlasCluster } from '../../atlasCluster.model.js';
import { ProvisioningError } from '../errors.js';
import { configuredClient, DONE, JobDoc, StepResult } from '../helpers.js';

const CLUSTER_READY_TIMEOUT_MS = 45 * 60 * 1000;

export async function waitClusterReady(job: JobDoc): Promise<StepResult> {
  const project = await AtlasProject.findById(job.projectId).lean();
  const cluster = await AtlasCluster.findById(job.clusterId);
  if (!project?.atlasProjectId || !cluster) throw new ProvisioningError('CLUSTER_MISSING', false);
  const { client } = await configuredClient(project.organizationId);

  const info = await client.getCluster(project.atlasProjectId, cluster.name);
  if (!info) throw new ProvisioningError('CLUSTER_MISSING', false);
  const tier = (info.replicationSpecs?.[0] as { regionConfigs?: { electableSpecs?: { instanceSize?: string } }[] } | undefined)?.regionConfigs?.[0]?.electableSpecs?.instanceSize;
  if (tier && tier !== 'M0') throw new ProvisioningError('UNEXPECTED_CLUSTER_TIER', false);

  if (info.stateName !== 'IDLE') {
    if (Date.now() - (job.stepStartedAt?.getTime() ?? Date.now()) > CLUSTER_READY_TIMEOUT_MS) throw new ProvisioningError('CLUSTER_READY_TIMEOUT', false);
    return { waitMs: env.PROVISIONING_WORKER_INTERVAL_MS };
  }

  const address = info.connectionStrings?.standardSrv ?? info.connectionStrings?.standard;
  if (!address || address.includes('@')) throw new ProvisioningError('CLUSTER_ADDRESS_MISSING', false);
  cluster.stateName = 'IDLE';
  cluster.connectionUri = address;
  cluster.mongoVersion = info.mongoDBVersion?.match(/^\d+\.\d+(\.\d+)?/)?.[0] ?? null;
  const srv = info.connectionStrings?.standardSrv?.replace(/^mongodb\+srv:\/\//, '').split(/[/?]/)[0];
  if (srv) cluster.srvHost = srv;
  await cluster.save();
  return DONE;
}
