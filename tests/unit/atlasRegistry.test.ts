/**
 * Tests for the Atlas infrastructure registry (H4): AtlasOrganization, AtlasProject,
 * AtlasCluster, ProvisioningJob, AuditLog, the tenant `infra` sub-document and
 * AtlasRegistryService. Own in-memory MongoDB, NODE_ENV=test (no .env), no Atlas calls.
 * All ids and secrets are made-up test values.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';

type M = typeof import('../../src/modules/platform/atlas/atlasOrganization.model.js');
let rs: MongoMemoryReplSet;
let AtlasOrganization: M['AtlasOrganization'];
let AtlasProject: typeof import('../../src/modules/platform/atlas/atlasProject.model.js').AtlasProject;
let AtlasCluster: typeof import('../../src/modules/platform/atlas/atlasCluster.model.js').AtlasCluster;
let ProvisioningJob: typeof import('../../src/modules/platform/atlas/provisioningJob.model.js').ProvisioningJob;
let AuditLog: typeof import('../../src/modules/platform/audit/auditLog.model.js').AuditLog;
let AuditService: typeof import('../../src/modules/platform/audit/audit.service.js').AuditService;
let AtlasRegistryService: typeof import('../../src/modules/platform/atlas/atlasRegistry.service.js').AtlasRegistryService;
let CredentialService: typeof import('../../src/modules/platform/credentials/credential.service.js').CredentialService;
let Credential: typeof import('../../src/modules/platform/credentials/credential.model.js').Credential;
let Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
let TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js').TenantService;
let runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;

const SA_SECRET = 'mdb_sa_sk_TestOnlySecretValue1234567890';
const DB_PASSWORD = 'tenant-db-password-test-only-123';
const hex24 = () => crypto.randomBytes(12).toString('hex');
const actor = { kind: 'system' as const, id: 'unit-test' };
let tenantA: Types.ObjectId;
let tenantB: Types.ObjectId;
let seq = 0;

const P = <T>(fn: () => PromiseLike<T>) => runAsPlatform(async () => await fn());
const newTenant = async () => {
  seq++;
  const { tenant } = await P(() =>
    TenantService.createTenantWithOwner({ tenantName: `Registry Co ${seq}`, owner: { name: 'Reg Owner', email: `reg${seq}@example.com`, password: 'password123' }, enforceSingleTrial: false })
  );
  return tenant;
};
const newOrg = (extra: Record<string, unknown> = {}) => AtlasOrganization.create({ atlasOrgId: hex24(), name: `org-${++seq}`, ...extra });
const newProject = (organizationId: Types.ObjectId, tenantId: Types.ObjectId | null, extra: Record<string, unknown> = {}) =>
  AtlasProject.create({ name: `insuraa-test-p${++seq}`, organizationId, tenantId, atlasProjectId: hex24(), ...extra });
const newCluster = (projectId: Types.ObjectId, tenantId: Types.ObjectId | null, extra: Record<string, unknown> = {}) =>
  AtlasCluster.create({ name: `t${++seq}`, projectId, tenantId, region: 'AP_SOUTH_1', ...extra });

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.NODE_ENV = 'test';
  process.env.APP_ENV = 'test';
  process.env.PLATFORM_MONGODB_URI = rs.getUri('insuraa_platform_registry_test');
  process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
  ({ AtlasOrganization } = await import('../../src/modules/platform/atlas/atlasOrganization.model.js'));
  ({ AtlasProject } = await import('../../src/modules/platform/atlas/atlasProject.model.js'));
  ({ AtlasCluster } = await import('../../src/modules/platform/atlas/atlasCluster.model.js'));
  ({ ProvisioningJob } = await import('../../src/modules/platform/atlas/provisioningJob.model.js'));
  ({ AuditLog } = await import('../../src/modules/platform/audit/auditLog.model.js'));
  ({ AuditService } = await import('../../src/modules/platform/audit/audit.service.js'));
  ({ AtlasRegistryService } = await import('../../src/modules/platform/atlas/atlasRegistry.service.js'));
  ({ CredentialService } = await import('../../src/modules/platform/credentials/credential.service.js'));
  ({ Credential } = await import('../../src/modules/platform/credentials/credential.model.js'));
  ({ Tenant } = await import('../../src/modules/platform/tenants/tenant.model.js'));
  ({ TenantService } = await import('../../src/modules/platform/tenants/tenant.service.js'));
  ({ runAsPlatform } = await import('../../src/core/context/requestContext.js'));
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const m of mongoose.modelNames()) await mongoose.model(m).syncIndexes();
  tenantA = (await newTenant())._id;
  tenantB = (await newTenant())._id;
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

// ---------------- create and retrieve ----------------

test('each registry model can be created and read back', async () => {
  const org = await newOrg({ serviceAccountClientId: `mdb_sa_id_${hex24()}` });
  const project = await newProject(org._id, tenantA);
  const cluster = await newCluster(project._id, tenantA, { srvHost: 'T1.abcde.mongodb.net', mongoVersion: '8.0' });
  const job = await ProvisioningJob.create({ tenantId: tenantA, type: 'PROVISION_TENANT', idempotencyKey: `key-${hex24()}` });
  const entry = await AuditService.record({ actor, action: 'atlas.project.created', resourceType: 'AtlasProject', resourceId: project._id.toString(), metadata: { region: 'AP_SOUTH_1' } });

  const o = await AtlasOrganization.findById(org._id).lean();
  assert.equal(o!.environment, 'test');
  assert.equal(o!.status, 'ACTIVE');
  assert.equal(o!.projectSoftLimit, 230);
  const p = await AtlasProject.findById(project._id).lean();
  assert.equal(p!.status, 'CREATING');
  assert.ok(p!.tenantId!.equals(tenantA));
  const c = await AtlasCluster.findById(cluster._id).lean();
  assert.equal(c!.tier, 'M0');
  assert.equal(c!.backingProvider, 'AWS');
  assert.equal(c!.srvHost, 't1.abcde.mongodb.net');
  assert.equal(c!.connectionStatus, 'UNKNOWN');
  const j = await ProvisioningJob.findById(job._id).lean();
  assert.equal(j!.status, 'PENDING');
  assert.equal(j!.activeSlot, `${tenantA}:PROVISION_TENANT`);
  const a = await AuditLog.findById(entry._id).lean();
  assert.equal(a!.action, 'atlas.project.created');
  assert.equal(a!.environment, 'test');
});

// ---------------- uniqueness ----------------

test('Atlas organization and project IDs are unique; project names unique per organization', async () => {
  const atlasOrgId = hex24();
  await newOrg({ atlasOrgId });
  await assert.rejects(newOrg({ atlasOrgId }), { code: 11000 });

  const org = await newOrg();
  const atlasProjectId = hex24();
  await newProject(org._id, null, { atlasProjectId, name: 'insuraa-test-unique' });
  await assert.rejects(newProject(org._id, null, { atlasProjectId }), { code: 11000 });
  await assert.rejects(newProject(org._id, null, { name: 'insuraa-test-unique' }), { code: 11000 });
  // Same name in another organization is allowed; a pending project without an Atlas ID is too.
  await newProject((await newOrg())._id, null, { name: 'insuraa-test-unique' });
  await newProject(org._id, null, { atlasProjectId: null });
  await newProject(org._id, null, { atlasProjectId: null });
});

test('the protected pre-existing organization cannot be registered', async () => {
  await assert.rejects(newOrg({ atlasOrgId: '674da5d37f7ee3091023127d' }), /protected/);
});

test('one project and one cluster per tenant; one cluster per project', async () => {
  const tenant = (await newTenant())._id;
  const org = await newOrg();
  const project = await newProject(org._id, tenant);
  await assert.rejects(newProject(org._id, tenant), { code: 11000 });
  await newCluster(project._id, tenant);
  await assert.rejects(newCluster(project._id, tenant), { code: 11000 });
});

// ---------------- free-first policy ----------------

test('only M0 clusters can be registered, and the tier can never change', async () => {
  const tenant = (await newTenant())._id;
  const project = await newProject((await newOrg())._id, tenant);
  for (const tier of ['M10', 'M20', 'M30', 'FLEX', 'm0']) {
    await assert.rejects(newCluster(project._id, tenant, { tier }), /only M0/);
  }
  const cluster = await newCluster(project._id, tenant);
  // Immutable + strict 'throw': changing it on a saved document is refused.
  cluster.set('tier', 'M10');
  await assert.rejects(cluster.save(), /immutable/);
  // Query updates that touch the tier are refused outright.
  await assert.rejects(AtlasCluster.updateOne({ _id: cluster._id }, { $set: { tier: 'M10' } }), /only M0/);
  await assert.rejects(AtlasCluster.findOneAndUpdate({ _id: cluster._id }, { tier: 'M10' }), /only M0/);
  await assert.rejects(AtlasCluster.updateMany({}, { $set: { tier: 'M10' } }), /only M0/);
  // Other fields can still be updated.
  await AtlasCluster.updateOne({ _id: cluster._id }, { $set: { connectionStatus: 'CONNECTED' } });
  const stored = await AtlasCluster.findById(cluster._id).lean();
  assert.equal(stored!.tier, 'M0');
  assert.equal(stored!.connectionStatus, 'CONNECTED');
});

test('cluster stores a host name only, never credentials or a connection string', async () => {
  const tenant = (await newTenant())._id;
  const project = await newProject((await newOrg())._id, tenant);
  for (const srvHost of ['mongodb+srv://u:p@t1.abcde.mongodb.net', 'u:p@t1.abcde.mongodb.net', 't1.abcde.mongodb.net/db']) {
    await assert.rejects(newCluster(project._id, tenant, { srvHost }), /host name only/);
  }
});

// ---------------- environment separation ----------------

test('records must belong to the running environment', async () => {
  await assert.rejects(newOrg({ environment: 'production' }), /must match the running APP_ENV/);
  await assert.rejects(newOrg({ environment: 'development' }), /must match the running APP_ENV/);
  await assert.rejects(newOrg({ environment: 'staging' }), /environment/);
  const org = await newOrg();
  org.set('environment', 'production');
  await assert.rejects(org.save());
});

test('a test-environment record cannot link to a production record', async () => {
  // A production organization written directly into the collection (as if data were mixed up).
  const { insertedId } = await mongoose.connection.db!.collection('atlasorganizations').insertOne({
    atlasOrgId: hex24(), name: 'prod-org', environment: 'production', status: 'ACTIVE', projectCount: 0, projectSoftLimit: 230,
  });
  await assert.rejects(newProject(insertedId as Types.ObjectId, null), { name: 'RegistryIntegrityError', message: /another environment/ });

  const tenant = await newTenant();
  await Tenant.collection.updateOne({ _id: tenant._id }, { $set: { 'infra.environment': 'production' } });
  await assert.rejects(newProject((await newOrg())._id, tenant._id), /another environment/);
});

// ---------------- relationships ----------------

test('cluster, job and tenant links must point to the same tenant', async () => {
  const org = await newOrg();
  const projectA = await newProject(org._id, tenantA === undefined ? null : (await newTenant())._id);
  const tA = projectA.tenantId!;
  await assert.rejects(newCluster(projectA._id, tenantB), /different tenant/);
  await assert.rejects(newCluster(projectA._id, null), /tenant reference does not match/);
  await assert.rejects(newCluster(new Types.ObjectId(), tA), /does not exist/);
  await assert.rejects(newProject(new Types.ObjectId(), tA), /does not exist/);
  await assert.rejects(newProject(org._id, new Types.ObjectId()), /does not exist/);

  const clusterA = await newCluster(projectA._id, tA);
  const job = await ProvisioningJob.create({ tenantId: tenantB, type: 'ROTATE_DB_PASSWORD', idempotencyKey: `key-${hex24()}` });
  job.projectId = projectA._id;
  await assert.rejects(job.save(), /different tenant/);

  // Tenant infra links: own resources are accepted, another tenant's are refused.
  const tenantDoc = await Tenant.findById(tA);
  tenantDoc!.infra.organizationId = org._id;
  tenantDoc!.infra.projectId = projectA._id;
  tenantDoc!.infra.clusterId = clusterA._id;
  tenantDoc!.infra.databaseName = 'insuraa_t000123';
  tenantDoc!.infra.databaseUser = 't000123_app';
  await tenantDoc!.save();
  const other = await Tenant.findById(tenantB);
  other!.infra.projectId = projectA._id;
  await assert.rejects(other!.save(), /different tenant/);
});

test('tenant credential link must be that tenant\'s database password', async () => {
  const tenant = await newTenant();
  const own = await CredentialService.store({ ownerId: tenant._id.toString(), purpose: 'tenant-db-password' }, DB_PASSWORD);
  const foreign = await CredentialService.store({ ownerId: tenantB.toString(), purpose: 'tenant-db-password' }, DB_PASSWORD);
  const doc = await Tenant.findById(tenant._id);
  doc!.infra.credentialId = foreign.id;
  await assert.rejects(doc!.save(), /different tenant or purpose/);
  doc!.infra.credentialId = own.id;
  await doc!.save();
  const json = JSON.stringify(await Tenant.findById(tenant._id));
  assert.ok(!json.includes(DB_PASSWORD));
});

// ---------------- provisioning jobs ----------------

test('duplicate provisioning is prevented', async () => {
  const tenant = (await newTenant())._id;
  const key = `signup-${hex24()}`;
  const first = await AtlasRegistryService.openProvisioningJob({ tenantId: tenant, type: 'PROVISION_TENANT', idempotencyKey: key });
  const again = await AtlasRegistryService.openProvisioningJob({ tenantId: tenant, type: 'PROVISION_TENANT', idempotencyKey: key });
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.ok(again.job._id.equals(first.job._id));

  // Two simultaneous identical requests still produce one job.
  const racingKey = `race-${hex24()}`;
  const other = (await newTenant())._id;
  const results = await Promise.all([1, 2, 3].map(() => AtlasRegistryService.openProvisioningJob({ tenantId: other, type: 'PROVISION_TENANT', idempotencyKey: racingKey })));
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(await ProvisioningJob.countDocuments({ idempotencyKey: racingKey }), 1);

  // A different key while a job is active is refused.
  await assert.rejects(AtlasRegistryService.openProvisioningJob({ tenantId: tenant, type: 'PROVISION_TENANT', idempotencyKey: `other-${hex24()}` }), /already has an active job/);
  // The same key for another tenant is refused.
  await assert.rejects(AtlasRegistryService.openProvisioningJob({ tenantId: tenantB, type: 'PROVISION_TENANT', idempotencyKey: key }), /different request/);

  // After completion the slot is free again.
  const job = await ProvisioningJob.findById(first.job._id);
  job!.status = 'PROVISIONING';
  await job!.save();
  job!.status = 'COMPLETED';
  await job!.save();
  const done = await ProvisioningJob.findById(job!._id).lean();
  assert.equal(done!.activeSlot, null);
  assert.ok(done!.startedAt && done!.completedAt);
  const next = await AtlasRegistryService.openProvisioningJob({ tenantId: tenant, type: 'PROVISION_TENANT', idempotencyKey: `again-${hex24()}` });
  assert.equal(next.created, true);
});

test('invalid statuses, transitions and error codes are refused', async () => {
  const tenant = (await newTenant())._id;
  const key = () => `key-${hex24()}`;
  await assert.rejects(ProvisioningJob.create({ tenantId: tenant, type: 'PROVISION_TENANT', idempotencyKey: key(), status: 'DONE' }), /status/);
  await assert.rejects(ProvisioningJob.create({ tenantId: tenant, type: 'UPGRADE_TO_M10', idempotencyKey: key() }), /type/);
  await assert.rejects(ProvisioningJob.create({ tenantId: tenant, type: 'PROVISION_TENANT', idempotencyKey: key(), status: 'COMPLETED' }), /must start as PENDING/);
  await assert.rejects(ProvisioningJob.create({ tenantId: tenant, type: 'PROVISION_TENANT', idempotencyKey: 'short' }), /idempotencyKey/);

  const job = await ProvisioningJob.create({ tenantId: tenant, type: 'PROVISION_TENANT', idempotencyKey: key() });
  job.errorCode = 'connection failed for mongodb://u:p@h';
  await assert.rejects(job.save(), /errorCode/);
  job.errorCode = 'ATLAS_RATE_LIMITED';
  job.status = 'FAILED_NEEDS_REVIEW';
  await job.save();
  job.status = 'COMPLETED';
  await assert.rejects(job.save(), /cannot move from FAILED_NEEDS_REVIEW to COMPLETED/);

  // Status can't be changed by a query update (only through save() and its rules).
  await assert.rejects(ProvisioningJob.updateOne({ _id: job._id }, { $set: { status: 'COMPLETED' } }), /only change through save/);
  await assert.rejects(ProvisioningJob.findOneAndUpdate({ _id: job._id }, { status: 'PENDING' }), /only change through save/);
  // Lease fields may be claimed with a query update.
  await ProvisioningJob.updateOne({ _id: job._id }, { $set: { 'lease.owner': 'worker-1', 'lease.expiresAt': new Date(Date.now() + 60000) } });
  assert.equal((await ProvisioningJob.findById(job._id).lean())!.lease.owner, 'worker-1');
});

// ---------------- credentials and serialization ----------------

test('organization secret is stored encrypted, linked by reference and never serialized', async () => {
  const org = await AtlasRegistryService.registerOrganization(
    { atlasOrgId: hex24(), name: 'insuraa-clients-001', serviceAccountClientId: `mdb_sa_id_${hex24()}`, serviceAccountSecret: SA_SECRET },
    actor
  );
  assert.ok(org.credentialId);
  assert.equal(await AtlasRegistryService.revealOrganizationSecret(org._id), SA_SECRET);

  const credential = await Credential.findById(org.credentialId).lean();
  assert.equal(credential!.ownerId, `atlasOrg:${org._id}`);
  assert.equal(credential!.purpose, 'atlas-service-account-secret');

  // Nothing readable anywhere in the platform database or in serialized documents.
  const everything = JSON.stringify(
    await Promise.all(['atlasorganizations', 'credentials', 'auditlogs'].map((c) => mongoose.connection.db!.collection(c).find({}).toArray()))
  );
  assert.ok(!everything.includes(SA_SECRET), 'secret found in the database');
  const orgJson = JSON.stringify(await AtlasOrganization.findById(org._id));
  const credJson = JSON.stringify(await Credential.findById(org.credentialId));
  assert.ok(!orgJson.includes(SA_SECRET) && !credJson.includes(SA_SECRET));
  assert.ok(!credJson.includes('"ciphertext"') && !credJson.includes('"iv"') && !credJson.includes('"tag"'));

  // Registration is audited without the secret.
  const [entry] = await AuditService.listForResource('AtlasOrganization', org._id.toString());
  assert.equal(entry.action, 'atlas.organization.registered');
  assert.equal(entry.metadata.serviceAccountLinked, true);
  await assert.rejects(
    AtlasRegistryService.registerOrganization({ atlasOrgId: org.atlasOrgId, name: 'dup' }, actor),
    /already registered/
  );
});

test('an organization cannot link another organization\'s credential', async () => {
  const a = await AtlasRegistryService.registerOrganization({ atlasOrgId: hex24(), name: 'org-a', serviceAccountClientId: `mdb_sa_id_${hex24()}`, serviceAccountSecret: SA_SECRET }, actor);
  const b = await AtlasOrganization.findById((await newOrg())._id);
  b!.credentialId = a.credentialId!;
  await assert.rejects(b!.save(), /does not belong to this organization/);
});

test('failed registration leaves no organization or secret behind', async () => {
  const atlasOrgId = hex24();
  const before = await Credential.countDocuments();
  // An invalid audit actor makes the last step fail after the secret was stored.
  await assert.rejects(
    AtlasRegistryService.registerOrganization({ atlasOrgId, name: 'will-fail', serviceAccountSecret: SA_SECRET }, { kind: 'robot' as never }),
  );
  assert.equal(await AtlasOrganization.countDocuments({ atlasOrgId }), 0);
  assert.equal(await Credential.countDocuments(), before);
});

// ---------------- audit log ----------------

test('audit metadata is redacted and entries are append-only', async () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVlLXRlc3Q';
  const entry = await AuditService.record({
    actor,
    action: 'atlas.dbuser.created',
    resourceType: 'Tenant',
    resourceId: tenantA.toString(),
    metadata: {
      databaseUser: 't000123_app',
      password: DB_PASSWORD,
      nested: { clientSecret: SA_SECRET, apiKey: 'abc', region: 'AP_SOUTH_1' },
      connection: 'anything',
      note: 'connected via mongodb+srv://t000123_app:pw@t1.abcde.mongodb.net/insuraa_t000123',
      header: `Bearer ${jwt}`,
      token: jwt,
      blob: crypto.randomBytes(32).toString('base64'),
      list: [{ secret: 'x' }, 'plain'],
      $where: 'drop',
      'a.b': 1,
    },
  });
  assert.equal(entry.redacted, true);
  const raw = JSON.stringify(await mongoose.connection.db!.collection('auditlogs').findOne({ _id: entry._id }));
  for (const leak of [DB_PASSWORD, SA_SECRET, 'mongodb+srv', jwt, 'pw@']) assert.ok(!raw.includes(leak), `audit leaked: ${leak}`);
  const m = entry.metadata as Record<string, any>;
  assert.equal(m.databaseUser, 't000123_app');
  assert.equal(m.password, '[REDACTED]');
  assert.equal(m.nested.clientSecret, '[REDACTED]');
  assert.equal(m.nested.apiKey, '[REDACTED]');
  assert.equal(m.nested.region, 'AP_SOUTH_1');
  assert.equal(m.connection, '[REDACTED]');
  assert.equal(m.note, '[REDACTED]');
  assert.equal(m.header, '[REDACTED]');
  assert.equal(m.blob, '[REDACTED]');
  assert.equal(m.list[0].secret, '[REDACTED]');
  assert.equal(m.list[1], 'plain');
  assert.ok(!('$where' in m) && '_where' in m && 'a_b' in m, 'operator-like keys must be neutralised');

  const clean = await AuditService.record({ actor, action: 'atlas.cluster.idle', resourceType: 'AtlasCluster', resourceId: 'c1', metadata: { state: 'IDLE' } });
  assert.equal(clean.redacted, false);

  await assert.rejects(AuditLog.updateOne({ _id: entry._id }, { $set: { action: 'x.y' } }), /append-only/);
  await assert.rejects(AuditLog.deleteOne({ _id: entry._id }), /append-only/);
  await assert.rejects(AuditLog.deleteMany({}), /append-only/);
  const doc = await AuditLog.findById(entry._id);
  doc!.set('action', 'changed.action');
  await assert.rejects(doc!.save(), /cannot be changed/);
  await assert.rejects(AuditService.record({ actor, action: 'Not Valid', resourceType: 'Tenant', resourceId: 'x' }), /action/);
});

// ---------------- existing tenant behaviour ----------------

test('existing tenant creation is unchanged and starts with an empty infra record', async () => {
  const tenant = await newTenant();
  // Test change (lifecycle phase): the old `status`/`trial` fields were replaced by `lifecycle`.
  assert.equal(tenant.lifecycle.state, 'ACTIVE_TRIAL');
  assert.ok(tenant.lifecycle.trialEndsAt && tenant.lifecycle.trialEndsAt.getTime() > Date.now());
  assert.equal(tenant.entitlements.policies.assigned, 50, 'trial policy quota assigned');
  // Updated in the master implementation: with PROVISIONING_MODE=off (this test's setting) a new
  // tenant is explicitly LEGACY_SHARED (shared database, trial starts now) instead of NOT_STARTED,
  // so it keeps working without a dedicated database. With provisioning on it starts NOT_STARTED.
  assert.equal(tenant.infra.status, 'LEGACY_SHARED');
  assert.equal(tenant.infra.environment, 'test');
  assert.equal(tenant.infra.projectId, null);
  const publicShape = TenantService.toPublic(tenant);
  assert.ok(!('infra' in publicShape), 'infra must not be sent to the client panel');
  assert.equal(publicShape.workspaceStatus, 'LEGACY_SHARED');
  assert.equal(publicShape.lifecycleState, 'ACTIVE_TRIAL');
});
