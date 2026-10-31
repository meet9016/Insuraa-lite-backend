/**
 * Step 7 — INITIALIZE_DATABASE
 * Connects to the client's own database as the client's user and prepares it:
 * the identity marker (_system.meta: which client and environment this database belongs to),
 * the collections, indexes and default settings.
 */
import { env } from '../../../../../config/env.js';
import { initializeTenantDatabase } from '../../../../../core/db/tenantDatabase.js';
import { Tenant } from '../../../tenants/tenant.model.js';
import { DONE, JobDoc, StepResult, withTenantConnection } from '../helpers.js';

export async function initializeDatabase(job: JobDoc): Promise<StepResult> {
  const tenantId = job.tenantId.toString();
  const tenant = await Tenant.findById(job.tenantId).select('settings').lean();
  await withTenantConnection(tenantId, (conn) => initializeTenantDatabase(conn, { tenantId, environment: env.APP_ENV, settings: tenant?.settings }));
  return DONE;
}
