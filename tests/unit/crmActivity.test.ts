/**
 * Client activity tracking and CRM time rules (npm run test:unit), on a throwaway in-memory MongoDB.
 *
 * - recordLogin moves lastLoginAt / lastActiveAt on the company and the membership, never backwards.
 * - touch writes at most once per ACTIVITY_WRITE_INTERVAL per member, also across servers (the
 *   stored value decides when the in-process cache is empty), and other members of the company
 *   update their own row.
 * - isBackgroundRequest: only the AI extraction status poll is ignored.
 * - dayBounds: the India business day as UTC instants; follow-up filters on the client list.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import crypto from 'node:crypto';
import mongoose, { Types } from 'mongoose';

let rs: MongoMemoryReplSet;
let Activity: typeof import('../../src/modules/platform/tenants/tenantActivity.service.js');
let Query: typeof import('../../src/modules/platform/crm/clientQuery.js');
let Ctx: typeof import('../../src/core/middlewares/tenantContext.middleware.js');
let Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
let Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;

const T = new Types.ObjectId();
const U1 = new Types.ObjectId();
const U2 = new Types.ObjectId();
let M1: Types.ObjectId;
let M2: Types.ObjectId;

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('crm_activity_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    EMAIL_TRANSPORT: 'disabled',
  });
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI);
  Activity = await import('../../src/modules/platform/tenants/tenantActivity.service.js');
  Query = await import('../../src/modules/platform/crm/clientQuery.js');
  Ctx = await import('../../src/core/middlewares/tenantContext.middleware.js');
  ({ Tenant } = await import('../../src/modules/platform/tenants/tenant.model.js'));
  ({ Membership } = await import('../../src/modules/platform/memberships/membership.model.js'));
  await Tenant.collection.insertOne({ _id: T, name: 'Activity Co', slug: 'activity-co', lifecycle: { state: 'ACTIVE_TRIAL' } });
  M1 = (await Membership.create({ userId: U1, tenantId: T, role: 'owner', status: 'active' }))._id;
  M2 = (await Membership.create({ userId: U2, tenantId: T, role: 'staff', status: 'active' }))._id;
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop();
});

const tenantActivity = async () => (await Tenant.findById(T).lean())!.activity ?? {};
const memberActive = async (id: Types.ObjectId) => (await Membership.findById(id).lean())!.lastActiveAt ?? null;
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 18, 6, 0) + minutes * 60_000);

test('recordLogin sets the company and the member, and never moves backwards', async () => {
  await Activity.recordLogin(T, U1, at(0));
  let a = await tenantActivity();
  assert.equal(a.lastLoginAt?.toISOString(), at(0).toISOString());
  assert.equal(a.lastActiveAt?.toISOString(), at(0).toISOString());
  assert.equal((await Membership.findById(M1).lean())!.lastLoginAt?.toISOString(), at(0).toISOString());
  await Activity.recordLogin(T, U1, at(-60)); // an older event arriving late
  a = await tenantActivity();
  assert.equal(a.lastLoginAt?.toISOString(), at(0).toISOString());
});

test('touch writes once per interval per member', async () => {
  Activity.clearThrottle();
  assert.equal(await Activity.touch(T, M1, at(1)), false, 'within 5 minutes of the stored login: nothing to write');
  assert.equal(await Activity.touch(T, M1, at(6)), true, 'after the interval: written');
  assert.equal((await tenantActivity()).lastActiveAt?.toISOString(), at(6).toISOString());
  assert.equal(await Activity.touch(T, M1, at(8)), false, 'cached: skipped without a query');
  assert.equal((await memberActive(M1))?.toISOString(), at(6).toISOString());
});

test('another server (empty cache) is still bounded by the stored value', async () => {
  Activity.clearThrottle();
  assert.equal(await Activity.touch(T, M1, at(9)), false);
  assert.equal((await memberActive(M1))?.toISOString(), at(6).toISOString());
});

test('each member of the company has their own activity; the company shows the latest', async () => {
  Activity.clearThrottle();
  assert.equal(await Activity.touch(T, M2, at(7)), true, 'member 2 never active: written (company row is recent, member row is not)');
  assert.equal((await memberActive(M2))?.toISOString(), at(7).toISOString());
  assert.equal((await tenantActivity()).lastActiveAt?.toISOString(), at(6).toISOString(), 'company updated less than 5 minutes ago: kept');
  Activity.clearThrottle();
  assert.equal(await Activity.touch(T, M2, at(20)), true);
  assert.equal((await tenantActivity()).lastActiveAt?.toISOString(), at(20).toISOString());
});

test('isBackgroundRequest: only the extraction status poll', () => {
  const req = (method: string, originalUrl: string) => ({ method, originalUrl }) as never;
  assert.equal(Ctx.isBackgroundRequest(req('GET', '/api/v1/app/policy-extractions/6650f0c2a1b2c3d4e5f60718')), true);
  assert.equal(Ctx.isBackgroundRequest(req('GET', '/api/v1/app/policy-extractions/6650f0c2a1b2c3d4e5f60718?x=1')), true);
  assert.equal(Ctx.isBackgroundRequest(req('GET', '/api/v1/app/policy-extractions?view=active&limit=1')), true, 'the status pill');
  assert.equal(Ctx.isBackgroundRequest(req('GET', '/api/v1/app/policy-extractions/6650f0c2a1b2c3d4e5f60718/document')), false);
  assert.equal(Ctx.isBackgroundRequest(req('POST', '/api/v1/app/policy-extractions')), false);
  assert.equal(Ctx.isBackgroundRequest(req('GET', '/api/v1/app/customers')), false);
});

test('dayBounds: the India business day as UTC', () => {
  // 18 Nov 2026 23:30 IST = 18:00 UTC -> day is 17 Nov 18:30 UTC .. 18 Nov 18:30 UTC
  const { start, end } = Query.dayBounds(new Date('2026-11-18T18:00:00Z'));
  assert.equal(start.toISOString(), '2026-11-17T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-11-18T18:30:00.000Z');
  // 00:15 IST on the 19th belongs to the next day
  assert.equal(Query.dayBounds(new Date('2026-11-18T18:45:00Z')).start.toISOString(), '2026-11-18T18:30:00.000Z');
});

test('client filters: staff scope always wins over a requested staffId', async () => {
  const me = new Types.ObjectId();
  const other = new Types.ObjectId();
  const f = await Query.clientFilter({ page: 1, limit: 20, sort: 'newest', staffId: other.toString() }, { staffId: me, hideClosed: true });
  const and = (f.$and as Record<string, unknown>[]).map((c) => JSON.stringify(c));
  assert.ok(and.includes(JSON.stringify({ 'crm.assignedStaffId': me })));
  assert.ok(!and.some((c) => c.includes(other.toString())));
});
