/**
 * `npm run tenants:migrate-lifecycle` in DRY-RUN mode only (no --apply), against a throwaway
 * in-memory database: it lists clients without a lifecycle and clients with a lifecycle but no
 * allowances, with what it would store, and changes nothing. (Audit fix #4. The --apply mode is not
 * run by any test.)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let rs: MongoMemoryReplSet;
let client: MongoClient;
let uri: string;

const dryRun = () =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn('npx', ['tsx', 'src/scripts/migrateLifecycle.ts'], { cwd: backend, shell: true, env: { ...process.env, NODE_ENV: 'test', APP_ENV: 'test', PLATFORM_MONGODB_URI: uri, PROVISIONING_MODE: 'off' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code: code ?? 1, out }));
  });

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  uri = rs.getUri('insuraa_platform_migrate_test');
  client = await MongoClient.connect(uri);
});

after(async () => {
  await client.close();
  await rs.stop({ doCleanup: true, force: true });
});

test('dry run lists what it would store and changes nothing', async () => {
  const tenants = client.db().collection('tenants');
  const ends = new Date(Date.now() + 3 * 86_400_000);
  const oldTrial = new ObjectId();
  const oldPaid = new ObjectId();
  const noAllowances = new ObjectId();
  await tenants.insertMany([
    { _id: oldTrial, name: 'Old Trial', slug: 'old-trial', status: 'trial', trial: { startedAt: new Date(), endsAt: ends } },
    { _id: oldPaid, name: 'Old Paid', slug: 'old-paid', status: 'active', trial: { startedAt: new Date(), endsAt: ends, convertedAt: new Date() } },
    { _id: noAllowances, name: 'Lifecycle Only', slug: 'lifecycle-only', lifecycle: { state: 'ACTIVE_TRIAL', trialEndsAt: ends }, infra: { status: 'LEGACY_SHARED' } },
  ]);
  const snapshot = JSON.stringify(await tenants.find({}).sort({ _id: 1 }).toArray());

  const run = await dryRun();
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /DRY RUN/);
  assert.match(run.out, /2 client\(s\) without a stored lifecycle/);
  assert.match(run.out, new RegExp(`${oldTrial}\\s+ACTIVE_TRIAL`));
  assert.match(run.out, new RegExp(`${oldPaid}\\s+ACTIVE_PAID`));
  assert.match(run.out, /1 client\(s\) with a lifecycle but no allowances/);
  assert.match(run.out, new RegExp(`${noAllowances}\\s+ACTIVE_TRIAL\\s+-> trial, policies 50`));
  assert.equal(JSON.stringify(await tenants.find({}).sort({ _id: 1 }).toArray()), snapshot, 'nothing written');
});
