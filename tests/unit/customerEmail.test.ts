/**
 * Customer email is optional (policy PDFs often mask it): the unique email index only covers
 * customers that have an email. Existing tenant databases are upgraded once on connection
 * (upgradeTenantDatabase, schema version 2): the old index is replaced, data is untouched, and a
 * second run (or a second server) changes nothing. New databases start at the latest version.
 * Throwaway in-memory MongoDB only.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Connection, Types } from 'mongoose';

let rs: MongoMemoryReplSet;
let db: typeof import('../../src/core/db/tenantDatabase.js');
let models: typeof import('../../src/core/db/tenantModels.js');
let validation: typeof import('../../src/modules/tenant/customers/customer.validation.js');
const open: Connection[] = [];

const connect = async (name: string) => {
  const conn = await mongoose.createConnection(rs.getUri(name)).asPromise();
  open.push(conn);
  return conn;
};
const emailIndex = async (conn: Connection) => (await conn.db!.collection('customers').indexes()).find((i) => i.name === 'tenantId_1_email_1');

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_customer_email_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
  });
  db = await import('../../src/core/db/tenantDatabase.js');
  models = await import('../../src/core/db/tenantModels.js');
  validation = await import('../../src/modules/tenant/customers/customer.validation.js');
});

after(async () => {
  for (const c of open) await c.close().catch(() => undefined);
  await rs.stop({ doCleanup: true, force: true });
});

test('existing database: the old unique email index is replaced once; customers without email are allowed, duplicates still refused', async () => {
  const conn = await connect('tenant_old_email');
  const tenantId = new Types.ObjectId();
  // A database set up before this change: version 1, unique index on every customer's email.
  const customers = conn.db!.collection('customers');
  await customers.createIndex({ tenantId: 1, email: 1 }, { unique: true, name: 'tenantId_1_email_1' });
  await customers.insertOne({ tenantId, name: 'Old Customer', email: 'old@example.com', phone: '9876500000', createdBy: new Types.ObjectId() });
  await conn.db!.collection('_system.meta').insertOne({ _id: 'tenant' as never, tenantId: tenantId.toString(), environment: 'test', schemaVersion: 1, initializedAt: new Date(), migrations: [{ version: 1, appliedAt: new Date() }] });
  assert.equal((await emailIndex(conn))?.partialFilterExpression, undefined);

  const meta = await db.verifyTenantIdentity(conn, { tenantId: tenantId.toString(), environment: 'test' });
  await db.upgradeTenantDatabase(conn, meta);
  const index = await emailIndex(conn);
  assert.ok(index?.unique, 'still unique');
  assert.deepEqual(index?.partialFilterExpression, { email: { $type: 'string' } }, 'only customers with an email');
  const after = await db.verifyTenantIdentity(conn, { tenantId: tenantId.toString(), environment: 'test' });
  assert.ok(after.migrations.some((m) => m.version === 2));
  assert.equal(after.schemaVersion, db.TENANT_SCHEMA_VERSION, 'every later step ran too');
  assert.equal(await customers.countDocuments(), 1, 'data untouched');

  await customers.insertOne({ tenantId, name: 'No Email A', phone: '9876500001' });
  await customers.insertOne({ tenantId, name: 'No Email B', phone: '9876500002' });
  await assert.rejects(customers.insertOne({ tenantId, name: 'Dup', email: 'old@example.com', phone: '9876500003' }), /E11000/);

  // Again (next connection, or another server): nothing changes, no error.
  await db.upgradeTenantDatabase(conn, after);
  await db.upgradeTenantDatabase(conn, meta);
  const versions = (await db.verifyTenantIdentity(conn, { tenantId: tenantId.toString(), environment: 'test' })).migrations.map((m) => m.version);
  assert.deepEqual(versions, Array.from({ length: db.TENANT_SCHEMA_VERSION }, (_, i) => i + 1));
});

test('new database: created at the latest version with the optional-email index', async () => {
  const conn = await connect('tenant_new_email');
  const tenantId = new Types.ObjectId().toString();
  const meta = await db.initializeTenantDatabase(conn, { tenantId, environment: 'test' });
  assert.equal(meta.schemaVersion, db.TENANT_SCHEMA_VERSION);
  assert.deepEqual(meta.migrations.map((m) => m.version), Array.from({ length: db.TENANT_SCHEMA_VERSION }, (_, i) => i + 1));
  assert.deepEqual((await emailIndex(conn))?.partialFilterExpression, { email: { $type: 'string' } });
  const { Customer } = models.modelsFor(conn);
  const by = new Types.ObjectId();
  await Customer.collection.insertOne({ tenantId: new Types.ObjectId(tenantId), name: 'A', phone: '9876500004', createdBy: by });
  await Customer.collection.insertOne({ tenantId: new Types.ObjectId(tenantId), name: 'B', phone: '9876500005', createdBy: by });
  assert.equal(await Customer.collection.countDocuments(), 2);
});

test('validation: email optional on create (empty = none); an empty email on update removes it; a bad email is refused', () => {
  const ok = validation.createCustomerSchema.parse({ name: 'Sample Holder', phone: '9876543210', email: '' });
  assert.equal(ok.email, undefined);
  assert.equal(validation.createCustomerSchema.parse({ name: 'Sample Holder', phone: '9876543210' }).email, undefined);
  assert.equal(validation.createCustomerSchema.parse({ name: 'Sample Holder', phone: '9876543210', email: ' A@Example.com ' }).email, 'a@example.com');
  assert.equal(validation.createCustomerSchema.safeParse({ name: 'Sample Holder', phone: '9876543210', email: 'DXXXXXX2@' }).success, false);
  assert.equal(validation.updateCustomerSchema.parse({ email: '' }).email, '');
});
