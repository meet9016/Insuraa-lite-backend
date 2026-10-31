/**
 * Unit tests for the Atlas API client (src/modules/platform/atlas/atlasClient.ts) against the
 * in-process mock Atlas server (tests/support/mockAtlasServer.ts). No real Atlas calls.
 * Covers OAuth and token reuse/refresh, timeouts, 429/5xx retries (POST is not retried), error
 * classification (capacity, conflict), response validation, and the safety guards
 * (M0 only, no cluster changes or upgrades, /32 access lists only, protected organization).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MockAtlas } from '../support/mockAtlasServer.js';
import { AtlasClient, AtlasApiError, assertFreeTierClusterBody, buildFreeClusterBody } from '../../src/modules/platform/atlas/atlasClient.js';

const ORG = 'ab'.repeat(12);
const CLIENT_ID = 'mdb_sa_id_unittest';
const SECRET = 'unit-test-secret-value-123';
let mock: MockAtlas;
let url: string;

const client = (over: Partial<ConstructorParameters<typeof AtlasClient>[0]> = {}) =>
  new AtlasClient({ baseUrl: url, clientId: CLIENT_ID, clientSecret: SECRET, retryBaseMs: 20, timeoutMs: 1500, ...over });

const expectCode = async (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof AtlasApiError, `expected AtlasApiError, got ${String(e)}`);
    assert.equal(e.code, code);
    assert.ok(!e.message.includes(SECRET), 'error message leaked the secret');
    return true;
  });

before(async () => {
  mock = new MockAtlas({ clientId: CLIENT_ID, clientSecret: SECRET, orgIds: [ORG], clusterReadyAfterPolls: 2 });
  url = await mock.start();
});
after(async () => mock.stop());

test('gets a token once and reuses it; wrong credentials are ATLAS_UNAUTHORIZED', async () => {
  const before = mock.requests.filter((r) => r.path === '/api/oauth/token').length;
  const c = client();
  await c.getProjectByName('does-not-exist');
  await c.getProjectByName('does-not-exist-2');
  assert.equal(mock.requests.filter((r) => r.path === '/api/oauth/token').length - before, 1);
  await expectCode(client({ clientSecret: 'wrong-secret-value-xyz' }).getProjectByName('x'), 'ATLAS_UNAUTHORIZED');
});

test('an expired token is replaced once on 401', async () => {
  const c = client();
  await c.getProjectByName('warm-up');
  mock.expireTokens();
  assert.equal(await c.getProjectByName('after-expiry'), null);
});

test('project lifecycle with documented shapes, versions and conflicts', async () => {
  const c = client();
  const p = await c.createProject({ orgId: ORG, name: 'insuraa-test-unit1', tags: { insuraaTenant: 't1' } });
  assert.match(p.id, /^[0-9a-f]{24}$/);
  assert.deepEqual(p.tags, [{ key: 'insuraaTenant', value: 't1' }]);
  assert.equal((await c.getProjectByName('insuraa-test-unit1'))?.id, p.id);
  await expectCode(c.createProject({ orgId: ORG, name: 'insuraa-test-unit1', tags: {} }), 'ATLAS_CONFLICT');
  const groupCalls = mock.requests.filter((r) => r.path.startsWith('/api/atlas/v2/groups'));
  assert.ok(groupCalls.every((r) => r.version === '2023-01-01'));
});

test('free cluster, database user and access list', async () => {
  // Test change: a longer client timeout here only. The mock starts a real local mongod for each
  // "cluster" inside the create request, which can take more than 1.5 s while other test files run
  // in parallel (seen as an intermittent ATLAS_TIMEOUT). No assertion changed.
  const c = client({ timeoutMs: 15_000 });
  const p = await c.createProject({ orgId: ORG, name: 'insuraa-test-unit2', tags: {} });
  const created = await c.createFreeCluster(p.id, { name: 'insuraa-tenant', regionName: 'AP_SOUTH_1' });
  assert.equal(created.stateName, 'CREATING');
  assert.ok(mock.requests.some((r) => r.path.endsWith('/clusters') && r.version === '2024-10-23'));
  let info = await c.getCluster(p.id, 'insuraa-tenant');
  info = await c.getCluster(p.id, 'insuraa-tenant');
  assert.equal(info?.stateName, 'IDLE');
  assert.match(info?.connectionStrings?.standard ?? '', /^mongodb:\/\/127\.0\.0\.1:\d+$/);
  await c.createDatabaseUser(p.id, { username: 't_unit', password: 'pw-unit-123456789', databaseName: 'insuraa_unit', clusterName: 'insuraa-tenant' });
  await expectCode(c.createDatabaseUser(p.id, { username: 't_unit', password: 'x'.repeat(20), databaseName: 'insuraa_unit', clusterName: 'insuraa-tenant' }), 'ATLAS_CONFLICT');
  await c.updateDatabaseUserPassword(p.id, 't_unit', 'new-pw-unit-123456');
  await c.addAccessListEntries(p.id, ['203.0.113.10/32'], 'unit');
  assert.deepEqual(mock.accessLists.get(p.id), [{ cidrBlock: '203.0.113.10/32', comment: 'unit' }]);
  assert.equal(await c.getCluster(p.id, 'missing-cluster'), null);
});

test('429 is retried after Retry-After, for POST too', async () => {
  mock.inject({ op: 'createProject', status: 429, errorCode: 'RATE_LIMITED', retryAfterSeconds: 1 });
  const slept: number[] = [];
  const c = client({ sleep: async (ms) => void slept.push(ms) });
  const p = await c.createProject({ orgId: ORG, name: 'insuraa-test-unit3', tags: {} });
  assert.ok(p.id);
  assert.ok(slept[0] >= 1000, `waited ${slept[0]} ms`);
});

test('5xx: GET is retried, POST is not (the worker decides)', async () => {
  mock.inject({ op: 'getProject', status: 503, times: 2 });
  assert.equal(await client().getProjectByName('retry-me'), null);
  mock.inject({ op: 'createProject', status: 500 });
  await expectCode(client().createProject({ orgId: ORG, name: 'insuraa-test-unit4', tags: {} }), 'ATLAS_UNAVAILABLE');
  assert.equal(await client().getProjectByName('insuraa-test-unit4'), null);
});

test('timeouts become ATLAS_TIMEOUT and GETs are retried', async () => {
  // First attempt hangs past the timeout, the retry answers normally.
  mock.inject({ op: 'getProject', delayMs: 700 });
  const c = client({ timeoutMs: 300, maxRetries: 2 });
  assert.equal(await c.getProjectByName('slow-then-fast'), null);
  mock.inject({ op: 'getProject', delayMs: 700, times: 5 });
  await expectCode(client({ timeoutMs: 300, maxRetries: 1 }).getProjectByName('always-slow'), 'ATLAS_TIMEOUT');
  mock.clearFailures();
});

test('capacity errors are classified ATLAS_CAPACITY (never retried as another tier)', async () => {
  const p = await client().createProject({ orgId: ORG, name: 'insuraa-test-unit5', tags: {} });
  mock.inject({ op: 'createCluster', status: 400, errorCode: 'NO_CAPACITY' });
  await expectCode(client().createFreeCluster(p.id, { name: 'insuraa-tenant', regionName: 'AP_SOUTH_1' }), 'ATLAS_CAPACITY');
  assert.ok(mock.clusterBodies.every((b) => (b as { replicationSpecs: { regionConfigs: { electableSpecs: { instanceSize: string } }[] }[] }).replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize === 'M0'));
});

test('guards: paid tiers, cluster changes, upgrades, open network and the protected organization', async () => {
  const c = client();
  assert.doesNotThrow(() => assertFreeTierClusterBody(buildFreeClusterBody('x', 'AP_SOUTH_1')));
  const paid = buildFreeClusterBody('x', 'AP_SOUTH_1');
  paid.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize = 'M10';
  await expectCode(c.request('POST', `/groups/${'cd'.repeat(12)}/clusters`, { body: paid }), 'ATLAS_GUARD_REFUSED');
  const dedicated = { ...buildFreeClusterBody('x', 'AP_SOUTH_1') };
  dedicated.replicationSpecs[0].regionConfigs[0].providerName = 'AWS';
  await expectCode(c.request('POST', `/groups/${'cd'.repeat(12)}/clusters`, { body: dedicated }), 'ATLAS_GUARD_REFUSED');
  await expectCode(c.request('POST', `/groups/${'cd'.repeat(12)}/clusters`, { body: { ...buildFreeClusterBody('x', 'AP_SOUTH_1'), diskSizeGB: 40 } }), 'ATLAS_GUARD_REFUSED');
  await expectCode(c.request('PATCH', `/groups/${'cd'.repeat(12)}/clusters/insuraa-tenant`, { body: { name: 'x' } }), 'ATLAS_GUARD_REFUSED');
  await expectCode(c.request('POST', `/groups/${'cd'.repeat(12)}/clusters/tenantUpgrade`, { body: {} }), 'ATLAS_GUARD_REFUSED');
  await expectCode(c.request('POST', `/groups/${'cd'.repeat(12)}/flexClusters:tenantUpgrade`, { body: {} }), 'ATLAS_GUARD_REFUSED');
  for (const cidr of ['0.0.0.0/0', '10.0.0.0/8', '203.0.113.0/24']) {
    await expectCode(c.addAccessListEntries('cd'.repeat(12), [cidr], 'x'), 'ATLAS_GUARD_REFUSED');
  }
  await expectCode(c.createProject({ orgId: '674da5d37f7ee3091023127d', name: 'nope', tags: {} }), 'ATLAS_GUARD_REFUSED');
  const refusedCalls = mock.requests.filter((r) => /tenantUpgrade|flexClusters/.test(r.path) || (r.method === 'PATCH' && r.path.includes('/clusters')));
  assert.equal(refusedCalls.length, 0, 'guarded requests must never reach Atlas');
});

test('unexpected response shapes are refused', async () => {
  const fake = (async () => new Response(JSON.stringify({ access_token: 'tok-1234567890', expires_in: 3600, token_type: 'Bearer' }), { status: 200 })) as typeof fetch;
  let call = 0;
  const shaped = (async (input: RequestInfo | URL) => {
    if (String(input).includes('/oauth/token')) return fake(input);
    call++;
    return new Response(JSON.stringify({ unexpected: true, call }), { status: 200 });
  }) as typeof fetch;
  await expectCode(client({ fetchImpl: shaped }).getProjectByName('x'), 'ATLAS_INVALID_RESPONSE');
});
