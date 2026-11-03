/**
 * `npm run tenants:migrate -- --tenant=<id> [--dry-run] [--no-switch]`
 *
 * Moves one LEGACY_SHARED tenant's business data into its own (already provisioned) database and,
 * after verification, switches the tenant to it (tenantMigration.service.ts). --dry-run only
 * counts. Never deletes the shared source data. Prints counts and per-collection results only.
 * In production it additionally requires --confirm-production.
 */
import { env } from '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { runAsPlatform } from '../core/context/requestContext.js';
import '../modules/platform/models.js';
import * as TenantMigrationService from '../modules/platform/tenants/tenantMigration.service.js';

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const flag = (name: string) => process.argv.includes(`--${name}`);

const main = async () => {
  const tenant = arg('tenant');
  if (!tenant) throw new Error('Usage: npm run tenants:migrate -- --tenant=<tenantId> [--dry-run] [--no-switch]');
  if (env.APP_ENV === 'production' && !flag('confirm-production')) throw new Error('Production migration needs --confirm-production.');
  await connectDatabase();
  const report = await runAsPlatform(() => TenantMigrationService.migrate(tenant, { dryRun: flag('dry-run'), switchToTenantDatabase: !flag('no-switch') }));
  console.log(`Tenant ${report.tenantId}: ${report.dryRun ? 'DRY RUN' : report.status}${report.switched ? ' (switched to its own database)' : ''}`);
  for (const c of report.collections) {
    console.log(`  ${c.name.padEnd(13)} source ${c.sourceCount}  target ${c.copiedCount}  ${report.dryRun ? '' : c.verified ? 'verified' : `NOT verified: ${c.problems.join('; ')}`}`);
  }
  if (!report.dryRun && report.status !== 'VERIFIED') process.exitCode = 1;
};

main()
  .catch((error) => {
    console.error(`Migration failed: ${(error as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
