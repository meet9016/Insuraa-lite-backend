/**
 * `npm run tenants:audit-shared`: READ-ONLY check before removing the shared-database code path.
 *
 * Clients created before every client got its own Atlas database (and clients created while
 * PROVISIONING_MODE=off) keep customers, policies, claims and staff profiles in four shared
 * collections of the platform database. This script reports, without changing anything:
 *   - clients still on the shared database (LEGACY_SHARED), with their lifecycle state;
 *   - documents in each shared collection, per client, and rows whose client no longer exists;
 *   - a verdict: SAFE (nothing uses the shared collections) or NOT SAFE (with what to migrate).
 * When SAFE it prints the commands to drop the four empty collections for a person to run.
 * It never drops, deletes or migrates anything. Run it against production with that
 * environment's PLATFORM_MONGODB_URI; it only reads and counts.
 */
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { env } from '../config/env.js';

const SHARED = ['customers', 'policies', 'claims', 'staffprofiles'];

const main = async () => {
  await connectDatabase();
  const db = mongoose.connection.db!;
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const tenants = db.collection('tenants');

  const legacy = await tenants
    .find({ $or: [{ 'infra.status': 'LEGACY_SHARED' }, { infra: { $exists: false } }], 'lifecycle.state': { $ne: 'DELETED' } }, { projection: { name: 1, 'lifecycle.state': 1, status: 1, 'infra.status': 1 } })
    .toArray();
  const knownIds = new Set((await tenants.find({}, { projection: { _id: 1 } }).toArray()).map((t) => t._id.toString()));

  console.log(`Shared-database audit (APP_ENV=${env.APP_ENV}, database ${env.PLATFORM_DB_NAME}). Read-only.\n`);
  console.log(`Clients still on the shared database: ${legacy.length}`);
  for (const t of legacy) {
    const state = (t.lifecycle as { state?: string } | undefined)?.state ?? `(no lifecycle; old status ${String(t.status ?? '-')})`;
    console.log(`  ${t._id}  ${String(t.name).padEnd(30)} ${state}  infra=${(t.infra as { status?: string } | undefined)?.status ?? 'none'}`);
  }

  let totalDocs = 0;
  let orphans = 0;
  console.log('\nShared collections:');
  for (const name of SHARED) {
    if (!existing.has(name)) {
      console.log(`  ${name.padEnd(14)} (does not exist)`);
      continue;
    }
    const perTenant = await db.collection(name).aggregate<{ _id: unknown; n: number }>([{ $group: { _id: '$tenantId', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray();
    const count = perTenant.reduce((s, r) => s + r.n, 0);
    const orphanRows = perTenant.filter((r) => !r._id || !knownIds.has(String(r._id))).reduce((s, r) => s + r.n, 0);
    totalDocs += count;
    orphans += orphanRows;
    console.log(`  ${name.padEnd(14)} ${count} document(s) from ${perTenant.length} client(s)${orphanRows ? `, ${orphanRows} with no existing client` : ''}`);
    for (const r of perTenant.slice(0, 10)) console.log(`      client ${String(r._id)}: ${r.n}`);
  }

  console.log('');
  if (legacy.length === 0 && totalDocs === 0) {
    console.log('VERDICT: SAFE. No client uses the shared database and the shared collections are empty.');
    console.log('The shared-database code can be removed. To drop the empty collections, a person may run (mongosh):');
    for (const name of SHARED.filter((n) => existing.has(n))) console.log(`  db.getCollection('${name}').drop()`);
    console.log('Note: while the shared-database code is still deployed, the backend recreates these empty collections on start.');
  } else {
    console.log('VERDICT: NOT SAFE. Keep the shared-database code.');
    if (legacy.length) console.log(`  Migrate ${legacy.length} client(s) first: provision each from Super Admin, then npm run tenants:migrate -- --tenant=<id> --dry-run, then without --dry-run.`);
    if (orphans) console.log(`  ${orphans} shared row(s) belong to no existing client: review them before any removal.`);
    process.exitCode = 2;
  }
};

main()
  .catch((error) => {
    console.error(`Audit failed: ${(error as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
