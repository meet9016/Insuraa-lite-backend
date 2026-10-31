/**
 * `npm run tenants:audit-shared` against a throwaway database: reports NOT SAFE (exit 2) while a
 * client or a row still uses the shared collections, SAFE (exit 0) when nothing does, and never
 * changes any data (the shared rows and collections are still there afterwards).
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

const audit = () =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn('npx', ['tsx', 'src/scripts/auditSharedDatabase.ts'], { cwd: backend, shell: true, env: { ...process.env, NODE_ENV: 'test', APP_ENV: 'test', PLATFORM_MONGODB_URI: uri, PROVISIONING_MODE: 'off' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code: code ?? 1, out }));
  });

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  uri = rs.getUri('insuraa_platform_audit_test');
  client = await MongoClient.connect(uri);
});

after(async () => {
  await client.close();
  await rs.stop({ doCleanup: true, force: true });
});

test('NOT SAFE while a client uses the shared database; SAFE when nothing does; read-only', async () => {
  const db = client.db();
  const legacyId = new ObjectId();
  await db.collection('tenants').insertMany([
    { _id: legacyId, name: 'Legacy Co', slug: 'legacy-co', lifecycle: { state: 'ACTIVE_TRIAL' }, infra: { status: 'LEGACY_SHARED' } },
    { name: 'Own DB Co', slug: 'own-db', lifecycle: { state: 'ACTIVE_TRIAL' }, infra: { status: 'READY' } },
  ]);
  await db.collection('customers').insertOne({ tenantId: legacyId, name: 'Row' });

  const first = await audit();
  assert.equal(first.code, 2, first.out);
  assert.match(first.out, /Clients still on the shared database: 1/);
  assert.match(first.out, /customers\s+1 document/);
  assert.match(first.out, /VERDICT: NOT SAFE/);
  assert.equal(await db.collection('customers').countDocuments(), 1, 'nothing deleted');

  // After the client is migrated (simulated) and the row is gone: SAFE, with commands to run by hand.
  await db.collection('tenants').updateOne({ _id: legacyId }, { $set: { 'infra.status': 'READY' } });
  await db.collection('customers').deleteMany({});
  const second = await audit();
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /VERDICT: SAFE/);
  assert.match(second.out, /db\.getCollection\('customers'\)\.drop\(\)/);
  assert.ok((await db.listCollections({ name: 'customers' }).toArray()).length === 1, 'the collection is not dropped by the script');
});
