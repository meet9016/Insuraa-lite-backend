/**
 * Step 8 — VERIFY_CONNECTION
 * Two safety checks before the client may use the database:
 * 1. the identity marker names THIS client and environment;
 * 2. isolation: the client's user is REFUSED when writing to any other database.
 * Either fails -> the job stops (needs review); the client is never marked READY.
 */
import { env } from '../../../../../config/env.js';
import { verifyIsolation, verifyTenantIdentity } from '../../../../../core/db/tenantDatabase.js';
import { AtlasCluster } from '../../atlasCluster.model.js';
import { ProvisioningError } from '../errors.js';
import { DONE, JobDoc, StepResult, withTenantConnection } from '../helpers.js';

export async function verifyConnection(job: JobDoc): Promise<StepResult> {
  const tenantId = job.tenantId.toString();
  await withTenantConnection(tenantId, async (conn) => {
    await verifyTenantIdentity(conn, { tenantId, environment: env.APP_ENV });
    if (!(await verifyIsolation(conn))) throw new ProvisioningError('ISOLATION_CHECK_FAILED', false);
  });
  await AtlasCluster.updateOne({ _id: job.clusterId }, { $set: { connectionStatus: 'CONNECTED', lastHealthCheckAt: new Date() } });
  return DONE;
}
