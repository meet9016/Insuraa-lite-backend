/**
 * `npm run tenants:sync-network [-- --dry-run]`: re-applies ATLAS_TENANT_ACCESS_CIDRS to the IP
 * access list of every tenant Atlas project in this environment.
 *
 * Provisioning (step 6, CONFIGURE_NETWORK) adds the backend's IP only once. When the backend's
 * public IP changes (e.g. a dynamic ISP address), every tenant cluster starts refusing it and
 * requests fail with 503 WORKSPACE_UNAVAILABLE. Update ATLAS_TENANT_ACCESS_CIDRS in .env, then run
 * this. Atlas treats the POST as add-or-update, so running it again is harmless. Old entries are
 * NOT removed (do that in the Atlas UI if wanted). Entries pass the same /32-only guard as
 * provisioning. Prints project ids and counts, never credentials.
 */
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { env } from '../config/env.js';
import { AtlasProject } from '../modules/platform/atlas/atlasProject.model.js';
import { configuredClient } from '../modules/platform/atlas/provisioning/helpers.js';
import { flag } from './cliArgs.js';

const main = async (): Promise<void> => {
  const dryRun = flag('dry-run');
  const cidrs = env.ATLAS_TENANT_ACCESS_CIDRS;
  if (cidrs.length === 0) throw new Error('ATLAS_TENANT_ACCESS_CIDRS is not set.');
  await connectDatabase();

  const projects = await AtlasProject.find({ environment: env.APP_ENV, tenantId: { $ne: null }, atlasProjectId: { $ne: null } })
    .select('atlasProjectId organizationId tenantId')
    .lean();
  console.log(`Access list to apply: ${cidrs.join(', ')}. Tenant projects (${env.APP_ENV}): ${projects.length}.`);

  let ok = 0;
  let failed = 0;
  for (const project of projects) {
    const label = `project ${project.atlasProjectId} (tenant ${project.tenantId})`;
    if (dryRun) {
      console.log(`[dry-run] would update ${label}`);
      continue;
    }
    try {
      const { client } = await configuredClient(project.organizationId);
      await client.addAccessListEntries(project.atlasProjectId!, cidrs, `insuraa-backend-${env.APP_ENV}`);
      console.log(`✅ updated ${label}`);
      ok++;
    } catch (error) {
      console.error(`❌ failed ${label}: ${(error as Error)?.name ?? 'Error'} ${(error as { code?: string })?.code ?? ''} ${(error as { atlasErrorCode?: string })?.atlasErrorCode ?? ''}`);
      failed++;
    }
  }
  if (!dryRun) console.log(`Done. Updated: ${ok}. Failed: ${failed}. Atlas takes about a minute to apply the change.`);
  if (failed > 0) process.exitCode = 1;
};

main()
  .catch((error) => {
    console.error('Network sync failed:', (error as Error)?.message ?? error);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
