/**
 * In-process tests for provisioning (H6), tenant connections (H7) and permissions (P1), using an
 * in-memory platform database and the mock Atlas server (real auth-enabled mongods per "cluster").
 * No real Atlas calls; PROVISIONING_MODE=mock pointing at 127.0.0.1.
 *
 * Covers: two workers racing for the same jobs (exactly one project/cluster each), a crashed
 * worker's lease expiring and another finishing the job, resuming after an interruption by
 * adopting the project created by the earlier attempt, connection-cache isolation between
 * tenants, fail-closed identity checks, and permission defaults/overrides per membership.
 *
 * Pre-live fixes (strict organization, project ownership, Super Admin-only provisioning, async
 * cleanup) are covered at the end of this file.
 *
 * Test change (pre-live fix 3): tenants are now created through the Super Admin path
 * (createTenantShell) and provisioning is requested by an active Super Admin. The previous
 * `{ kind: 'system' }` actor is refused by design: only a Super Admin may start provisioning.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { MongoClient } from 'mongodb';
import { MockAtlas } from '../support/mockAtlasServer.js';

const ORG = 'ef'.repeat(12);
const CLIENT_ID = 'mdb_sa_id_provisioningtest';
const SECRET = 'provisioning-test-secret-123';
let rs: MongoMemoryReplSet;
let mock: MockAtlas;

type Mods = {
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  ProvisioningService: typeof import('../../src/modules/platform/atlas/provisioning.service.js');
  ProvisioningWorker: typeof import('../../src/jobs/provisioning.worker.js').ProvisioningWorker;
  ProvisioningJob: typeof import('../../src/modules/platform/atlas/provisioningJob.model.js').ProvisioningJob;
  AtlasProject: typeof import('../../src/modules/platform/atlas/atlasProject.model.js').AtlasProject;
  AtlasCluster: typeof import('../../src/modules/platform/atlas/atlasCluster.model.js').AtlasCluster;
  ensureEnvOrganization: typeof import('../../src/modules/platform/atlas/atlasClientFactory.js').ensureEnvOrganization;
  tenantConnections: typeof import('../../src/core/db/tenantConnections.js').tenantConnections;
  runWithContext: typeof import('../../src/core/context/requestContext.js').runWithContext;
  runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;
  perms: typeof import('../../src/modules/platform/memberships/permissions.js');
  AuditLog: typeof import('../../src/modules/platform/audit/auditLog.model.js').AuditLog;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  AtlasOrganization: typeof import('../../src/modules/platform/atlas/atlasOrganization.model.js').AtlasOrganization;
  AtlasRegistryService: typeof import('../../src/modules/platform/atlas/atlasRegistry.service.js');
  TenantOnboardingService: typeof import('../../src/modules/platform/tenants/tenantOnboarding.service.js');
  AuthService: typeof import('../../src/modules/auth/auth.service.js');
  env: typeof import('../../src/config/env.js').env;
};
const m = {} as Mods;
let seq = 0;
let superAdminId: Types.ObjectId;
/** The only kind of actor allowed to start provisioning. */
const SA = () => ({ kind: 'user' as const, id: superAdminId.toString() });

/** A client as the Super Admin creates it (no owner yet; provisioning starts separately). */
const newTenant = async () => {
  seq++;
  return m.runAsPlatform(() => m.TenantService.createTenantShell({ companyName: `Prov Co ${seq}` }, superAdminId));
};

/** Ticks the given workers until no job of these tenants is active (or times out). */
const drain = async (workers: InstanceType<Mods['ProvisioningWorker']>[], tenantIds: Types.ObjectId[], timeoutMs = 60_000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await Promise.all(workers.map((w) => w.tick()));
    const active = await m.ProvisioningJob.countDocuments({ tenantId: { $in: tenantIds }, status: { $in: ['PENDING', 'PROVISIONING', 'WAITING_CAPACITY'] } });
    if (active === 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('provisioning did not finish in time');
};

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mock = new MockAtlas({ clientId: CLIENT_ID, clientSecret: SECRET, orgIds: [ORG], clusterReadyAfterPolls: 2 });
  mock.byNameUnknownAs401 = true; // as observed on real Atlas: provisioning must not rely on by-name lookups
  const url = await mock.start();
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_provisioning_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'mock',
    ATLAS_API_BASE_URL: url,
    ATLAS_ORG_ID: ORG,
    ATLAS_SERVICE_ACCOUNT_CLIENT_ID: CLIENT_ID,
    ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: SECRET,
    ATLAS_TENANT_ACCESS_CIDRS: '127.0.0.1/32',
    PROVISIONING_WORKER_INTERVAL_MS: '200',
    PROVISIONING_RETRY_BASE_MS: '50',
    PROVISIONING_CAPACITY_RETRY_MS: '200',
    ATLAS_HTTP_TIMEOUT_MS: '3000',
  });
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.ProvisioningService = await import('../../src/modules/platform/atlas/provisioning.service.js');
  m.ProvisioningWorker = (await import('../../src/jobs/provisioning.worker.js')).ProvisioningWorker;
  m.ProvisioningJob = (await import('../../src/modules/platform/atlas/provisioningJob.model.js')).ProvisioningJob;
  m.AtlasProject = (await import('../../src/modules/platform/atlas/atlasProject.model.js')).AtlasProject;
  m.AtlasCluster = (await import('../../src/modules/platform/atlas/atlasCluster.model.js')).AtlasCluster;
  m.ensureEnvOrganization = (await import('../../src/modules/platform/atlas/atlasClientFactory.js')).ensureEnvOrganization;
  m.tenantConnections = (await import('../../src/core/db/tenantConnections.js')).tenantConnections;
  ({ runWithContext: m.runWithContext, runAsPlatform: m.runAsPlatform } = await import('../../src/core/context/requestContext.js'));
  m.perms = await import('../../src/modules/platform/memberships/permissions.js');
  m.AuditLog = (await import('../../src/modules/platform/audit/auditLog.model.js')).AuditLog;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.AtlasOrganization = (await import('../../src/modules/platform/atlas/atlasOrganization.model.js')).AtlasOrganization;
  m.AtlasRegistryService = await import('../../src/modules/platform/atlas/atlasRegistry.service.js');
  m.TenantOnboardingService = await import('../../src/modules/platform/tenants/tenantOnboarding.service.js');
  m.AuthService = await import('../../src/modules/auth/auth.service.js');
  m.env = (await import('../../src/config/env.js')).env;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  await m.ensureEnvOrganization();
  superAdminId = (await m.runAsPlatform(() => m.User.create({ name: 'Platform Admin', email: 'platform-admin@example.com', password: 'password123', isSuperAdmin: true })))._id;
});

after(async () => {
  await m.tenantConnections.closeAll();
  await mongoose.disconnect();
  await mock.stop();
  await rs.stop({ doCleanup: true, force: true });
});

// Test change (lifecycle phase): checks the new lifecycle state instead of the old status field.
test('new tenants start PROVISIONING with no trial and no allowances until READY', async () => {
  const t = await newTenant();
  assert.equal(t.infra.status, 'NOT_STARTED');
  assert.equal(t.lifecycle.state, 'PROVISIONING');
  assert.equal(t.lifecycle.trialStartedAt ?? null, null);
  assert.equal(t.entitlements.source, 'none');
});

test('two workers racing: each tenant gets exactly one project, cluster and database, then READY', async () => {
  const tenants = [await newTenant(), await newTenant(), await newTenant()];
  for (const t of tenants) {
    await m.ProvisioningService.requestProvisioning(t._id, SA());
    await m.ProvisioningService.requestProvisioning(t._id, SA()); // duplicate request
  }
  const w1 = new m.ProvisioningWorker();
  const w2 = new m.ProvisioningWorker();
  await drain([w1, w2], tenants.map((t) => t._id));
  for (const t of tenants) {
    assert.equal(await m.ProvisioningJob.countDocuments({ tenantId: t._id }), 1);
    assert.equal(await m.AtlasProject.countDocuments({ tenantId: t._id }), 1);
    const fresh = await m.Tenant.findById(t._id).lean();
    assert.equal(fresh!.infra.status, 'READY');
    assert.ok(fresh!.lifecycle.trialStartedAt && fresh!.lifecycle.trialEndsAt, 'trial starts at READY');
    assert.equal(fresh!.lifecycle.state, 'ACTIVE_TRIAL');
    assert.equal(fresh!.entitlements.policies.assigned, 50);
    assert.equal(fresh!.entitlements.aiCredits.assigned, 50);
    assert.equal(fresh!.infra.databaseName, `insuraa_${t._id}`);
    const job = await m.ProvisioningJob.findOne({ tenantId: t._id }).lean();
    assert.equal(job!.status, 'COMPLETED');
  }
  const names = [...mock.projects.values()].map((p) => p.name);
  assert.equal(new Set(names).size, names.length, 'no duplicate Atlas projects');
  assert.ok(mock.clusterBodies.every((b) => JSON.stringify(b).includes('"instanceSize":"M0"')), 'only M0 requested');
});

test('tenant connections are separate per tenant and verified', async () => {
  const [a, b] = await m.Tenant.find({ 'infra.status': 'READY' }).limit(2).lean();
  const ma = await m.tenantConnections.getTenantModels(a);
  const mb = await m.tenantConnections.getTenantModels(b);
  assert.notEqual(ma.Customer, mb.Customer, 'models must not be shared between tenants');
  assert.notEqual(ma.Customer.db.name, mb.Customer.db.name);
  const userId = new Types.ObjectId();
  await m.runWithContext({ tenantId: a._id, userId }, async () => void (await ma.Customer.create({ name: 'Only A', email: 'a@x.in', phone: '9000000000', createdBy: userId })));
  const inB = await m.runWithContext({ tenantId: b._id, userId }, async () => await mb.Customer.countDocuments({}));
  const inA = await m.runWithContext({ tenantId: a._id, userId }, async () => await ma.Customer.countDocuments({}));
  assert.equal(inA, 1);
  assert.equal(inB, 0);
  // Same models come back from the cache.
  assert.equal(await m.tenantConnections.getTenantModels(a), ma);
});

test('a database whose identity marker names another tenant is refused and audited', async () => {
  const [a, b] = await m.Tenant.find({ 'infra.status': 'READY' }).limit(2).lean();
  await m.tenantConnections.evict(a._id.toString());
  const project = await m.AtlasProject.findOne({ tenantId: a._id }).lean();
  const root = await MongoClient.connect(mock.rootUri(project!.atlasProjectId!, 'insuraa-tenant'));
  const meta = root.db(a.infra.databaseName!).collection('_system.meta');
  await meta.updateOne({ _id: 'tenant' as never }, { $set: { tenantId: b._id.toString() } });
  await assert.rejects(m.tenantConnections.getTenantModels(a), { code: 'WORKSPACE_UNAVAILABLE' });
  assert.ok(await m.AuditLog.exists({ action: 'security.tenant_identity_mismatch', resourceId: a._id.toString() }));
  await meta.updateOne({ _id: 'tenant' as never }, { $set: { environment: 'production', tenantId: a._id.toString() } });
  await assert.rejects(m.tenantConnections.getTenantModels(a), { code: 'WORKSPACE_UNAVAILABLE' });
  await meta.updateOne({ _id: 'tenant' as never }, { $set: { environment: 'test' } });
  assert.ok(await m.tenantConnections.getTenantModels(a));
  await root.close();
});

test('a crashed worker\'s lease expires and another worker finishes the job', async () => {
  const t = await newTenant();
  const { job } = await m.ProvisioningService.requestProvisioning(t._id, SA());
  // A worker claimed the job and died (lease still valid).
  await m.ProvisioningJob.updateOne({ _id: job._id }, { $set: { 'lease.owner': 'crashed-worker', 'lease.expiresAt': new Date(Date.now() + 60_000) } });
  const w = new m.ProvisioningWorker();
  assert.equal(await w.tick(), 0, 'a job with a live lease is not taken');
  await m.ProvisioningJob.updateOne({ _id: job._id }, { $set: { 'lease.expiresAt': new Date(Date.now() - 1000) } });
  await drain([w], [t._id]);
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY');
});

test('resume after interruption adopts the project the earlier attempt created', async () => {
  const t = await newTenant();
  const { job } = await m.ProvisioningService.requestProvisioning(t._id, SA());
  // The first attempt created the Atlas project but crashed before saving its id.
  mock.inject({ op: 'createProject', status: 503 });
  const w = new m.ProvisioningWorker(1000);
  // A retry delay longer than the tick: with 50 ms, the same tick could take the job again before the checks below.
  const retryBase = m.env.PROVISIONING_RETRY_BASE_MS;
  (m.env as { PROVISIONING_RETRY_BASE_MS: number }).PROVISIONING_RETRY_BASE_MS = 60_000;
  await w.tick(); // createProject fails with 503 -> retry scheduled
  (m.env as { PROVISIONING_RETRY_BASE_MS: number }).PROVISIONING_RETRY_BASE_MS = retryBase;
  const after1 = await m.ProvisioningJob.findById(job._id).lean();
  assert.equal(after1!.status, 'PENDING');
  assert.equal(after1!.attempts, 1);
  assert.equal(after1!.errorCode, 'ATLAS_UNAVAILABLE');
  await m.ProvisioningJob.updateOne({ _id: job._id }, { $set: { nextRetryAt: new Date() } });
  await drain([w], [t._id]);
  assert.equal(await m.AtlasProject.countDocuments({ tenantId: t._id }), 1);
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY');
});

test('non-retryable failure stops at FAILED_NEEDS_REVIEW and never marks the tenant READY', async () => {
  const t = await newTenant();
  const { job } = await m.ProvisioningService.requestProvisioning(t._id, SA());
  mock.inject({ op: 'createProject', status: 403, errorCode: 'FORBIDDEN' });
  await drain([new m.ProvisioningWorker()], [t._id]);
  const failed = await m.ProvisioningJob.findById(job._id).lean();
  assert.equal(failed!.status, 'FAILED_NEEDS_REVIEW');
  assert.equal(failed!.errorCode, 'ATLAS_FORBIDDEN');
  assert.equal(failed!.atlasError?.status, 403, 'Atlas reason recorded');
  assert.equal(failed!.atlasError?.code, 'FORBIDDEN');
  assert.equal(failed!.atlasError?.operation, 'POST /groups');
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'FAILED_NEEDS_REVIEW');
  await m.ProvisioningService.retry(job._id.toString(), SA());
  await drain([new m.ProvisioningWorker()], [t._id]);
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY');
});

test('no free capacity -> WAITING_CAPACITY, no paid fallback, recovers on retry', async () => {
  const t = await newTenant();
  const { job } = await m.ProvisioningService.requestProvisioning(t._id, SA());
  const bodiesBefore = mock.clusterBodies.length;
  mock.inject({ op: 'createCluster', status: 400, errorCode: 'NO_CAPACITY' });
  const w = new m.ProvisioningWorker();
  await w.tick();
  const waiting = await m.ProvisioningJob.findById(job._id).lean();
  assert.equal(waiting!.status, 'WAITING_CAPACITY');
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'WAITING_CAPACITY');
  assert.ok(mock.clusterBodies.slice(bodiesBefore).every((b) => JSON.stringify(b).includes('"instanceSize":"M0"')));
  await new Promise((r) => setTimeout(r, 250)); // PROVISIONING_CAPACITY_RETRY_MS
  await drain([w], [t._id]);
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY');
});

test('permissions: role defaults, grants, denials, unknown values and no platform rights', () => {
  const { effectivePermissions, ROLE_PERMISSIONS } = m.perms;
  assert.ok(!ROLE_PERMISSIONS.staff.includes('customers.delete'));
  assert.ok(ROLE_PERMISSIONS.manager.includes('customers.delete'));
  assert.ok(ROLE_PERMISSIONS.admin.includes('team.invite') && !ROLE_PERMISSIONS.manager.includes('team.invite'));
  assert.ok(effectivePermissions('staff', ['customers.delete']).includes('customers.delete'));
  assert.ok(!effectivePermissions('admin', [], ['team.invite']).includes('team.invite'));
  assert.ok(!effectivePermissions('viewer', ['platform.admin', 'superadmin', '*']).some((p) => !p.includes('.') || p.startsWith('platform')));
  assert.deepEqual(effectivePermissions('owner'), [...ROLE_PERMISSIONS.owner].sort());
});

// ======================= Pre-live fixes =======================

const jobOf = async (tenantId: Types.ObjectId) => (await m.ProvisioningJob.findOne({ tenantId }).lean())!;
const configuredOrg = async () => (await m.AtlasOrganization.findOne({ atlasOrgId: ORG }).lean())!;

/** Ticks a worker until the job's cleanup is no longer pending or running. */
const drainCleanup = async (jobId: Types.ObjectId, timeoutMs = 30_000) => {
  const w = new m.ProvisioningWorker();
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await w.tick();
    const job = await m.ProvisioningJob.findById(jobId).lean();
    if (!['PENDING', 'IN_PROGRESS'].includes(job!.cleanup.status)) return job!;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('cleanup did not finish in time');
};

/** Provisions a new tenant with an injected failure (if any) and expects FAILED_NEEDS_REVIEW. */
const failedTenant = async (failure?: Parameters<MockAtlas['inject']>[0]) => {
  const t = await newTenant();
  await m.ProvisioningService.requestProvisioning(t._id, SA());
  if (failure) mock.inject(failure);
  await drain([new m.ProvisioningWorker()], [t._id]);
  const job = await jobOf(t._id);
  assert.equal(job.status, 'FAILED_NEEDS_REVIEW');
  return { t, job };
};

test('fix 1: only ATLAS_ORG_ID is used, even when other organizations are registered (and older)', async () => {
  // Two other organizations with service accounts, made OLDER than the configured one.
  const decoys = [];
  for (const [i, id] of ['12', '34'].entries()) {
    const org = await m.AtlasRegistryService.registerOrganization(
      { atlasOrgId: id.repeat(12), name: `decoy-${i}`, serviceAccountClientId: `mdb_sa_id_decoy${i}`, serviceAccountSecret: `decoy-secret-value-${i}-xxxxxxxx` },
      { kind: 'system', id: 'test' }
    );
    await m.AtlasOrganization.collection.updateOne({ _id: org._id }, { $set: { createdAt: new Date('2020-01-01') } });
    decoys.push(org._id);
  }
  const t = await newTenant();
  await m.ProvisioningService.requestProvisioning(t._id, SA());
  await drain([new m.ProvisioningWorker()], [t._id]);
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY');
  const project = await m.AtlasProject.findOne({ tenantId: t._id }).lean();
  assert.equal(project!.organizationId.toString(), (await configuredOrg())._id.toString());
  assert.equal(mock.projects.get(project!.atlasProjectId!)!.orgId, ORG);
  for (const id of decoys) assert.equal((await m.AtlasOrganization.findById(id).lean())!.projectCount, 0, 'decoy organization never reserved');
  assert.equal(await m.AtlasOrganization.countDocuments({ _id: { $in: decoys } }), 2, 'decoys are kept, just never used');
});

test('fix 1: disabled, unregistered, protected or mismatched organization fails safely without fallback', async () => {
  const org = await configuredOrg();
  const expectFailure = async (code: string, prepare: () => void | Promise<unknown>, restore: () => void | Promise<unknown>) => {
    const projectsBefore = mock.projects.size;
    const t = await newTenant();
    await prepare();
    try {
      await m.ProvisioningService.requestProvisioning(t._id, SA());
      await drain([new m.ProvisioningWorker()], [t._id]);
    } finally {
      await restore();
    }
    const job = await jobOf(t._id);
    assert.equal(job.status, 'FAILED_NEEDS_REVIEW', code);
    assert.equal(job.errorCode, code);
    assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'FAILED_NEEDS_REVIEW');
    assert.equal(await m.AtlasProject.countDocuments({ tenantId: t._id }), 0, `${code}: no project registered`);
    assert.equal(mock.projects.size, projectsBefore, `${code}: nothing created in Atlas`);
  };
  await expectFailure(
    'ORGANIZATION_DISABLED',
    () => m.AtlasOrganization.updateOne({ _id: org._id }, { $set: { status: 'DISABLED' } }),
    () => m.AtlasOrganization.updateOne({ _id: org._id }, { $set: { status: 'ACTIVE' } })
  );
  await expectFailure('ORGANIZATION_NOT_REGISTERED', () => void (m.env.ATLAS_ORG_ID = '56'.repeat(12)), () => void (m.env.ATLAS_ORG_ID = ORG));
  await expectFailure('ORGANIZATION_PROTECTED', () => void (m.env.ATLAS_ORG_ID = '674da5d37f7ee3091023127d'), () => void (m.env.ATLAS_ORG_ID = ORG));
  await expectFailure(
    'ORGANIZATION_CREDENTIAL_MISMATCH',
    () => void (m.env.ATLAS_SERVICE_ACCOUNT_CLIENT_ID = 'mdb_sa_id_someoneelse'),
    () => void (m.env.ATLAS_SERVICE_ACCOUNT_CLIENT_ID = CLIENT_ID)
  );

  // A job that (somehow) reserved another organization is refused at its next step.
  const decoy = (await m.AtlasOrganization.findOne({ atlasOrgId: '12'.repeat(12) }).lean())!;
  const t = await newTenant();
  const { job } = await m.ProvisioningService.requestProvisioning(t._id, SA());
  await m.ProvisioningJob.updateOne({ _id: job._id }, { $set: { organizationId: decoy._id } });
  await drain([new m.ProvisioningWorker()], [t._id]);
  assert.equal((await jobOf(t._id)).errorCode, 'ORGANIZATION_MISMATCH');
  assert.equal(await m.AtlasProject.countDocuments({ tenantId: t._id }), 0);
});

test('fix 1: a rotated service-account secret in the environment replaces the stored one', async () => {
  const org = await configuredOrg();
  assert.equal(await m.ensureEnvOrganization(), 'unchanged');
  const NEW_SECRET = 'rotated-provisioning-secret-456';
  mock.setClientSecret(NEW_SECRET);
  mock.expireTokens(); // Atlas rejects the old secret from now on
  m.env.ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET = NEW_SECRET; // the rest of this file keeps the new secret
  assert.equal(await m.ensureEnvOrganization(), 'credentials-updated');
  assert.equal(await m.AtlasRegistryService.revealOrganizationSecret(org._id), NEW_SECRET);
  assert.equal(await m.ensureEnvOrganization(), 'unchanged', 'idempotent');
  const audit = await m.AuditLog.findOne({ action: 'atlas.organization.credentials_updated', resourceId: org._id.toString() }).lean();
  assert.ok(audit && (audit.metadata as { serviceAccountRotated?: boolean }).serviceAccountRotated === true);
  const allAudit = JSON.stringify(await m.AuditLog.find({}).lean());
  assert.ok(!allAudit.includes(NEW_SECRET) && !allAudit.includes(SECRET), 'secrets never in audit logs');
  const t = await newTenant();
  await m.ProvisioningService.requestProvisioning(t._id, SA());
  await drain([new m.ProvisioningWorker()], [t._id]);
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY', 'provisioning works with the new secret');
});

test('fix 2: project created but its tags are missing -> ID saved, FAILED_NEEDS_REVIEW, cleanup removes it', async () => {
  mock.dropProjectTags = true;
  let result: Awaited<ReturnType<typeof failedTenant>>;
  try {
    result = await failedTenant();
  } finally {
    mock.dropProjectTags = false;
  }
  const { t, job } = result;
  assert.equal(job.errorCode, 'PROJECT_OWNERSHIP_UNVERIFIED');
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'FAILED_NEEDS_REVIEW', 'never READY');
  const project = (await m.AtlasProject.findOne({ tenantId: t._id }).lean())!;
  assert.ok(project.atlasProjectId, 'the Atlas project ID was saved before the ownership check');
  assert.equal(project.createdByInsuraa, true);
  assert.equal(project.status, 'FAILED');
  assert.ok(mock.projects.has(project.atlasProjectId!), 'not orphaned: Atlas has it and the registry knows its ID');
  assert.equal([...mock.clusters.values()].filter((c) => c.groupId === project.atlasProjectId).length, 0, 'no cluster in an unverified project');
  // Cleanup may delete it: same organization, expected name and Insuraa's proof of creation.
  await m.ProvisioningService.cleanup(job._id.toString(), SA());
  const cleaned = await drainCleanup(job._id);
  assert.equal(cleaned.cleanup.status, 'COMPLETED');
  assert.ok(!mock.projects.has(project.atlasProjectId!));
  assert.equal(await m.AtlasProject.countDocuments({ tenantId: t._id }), 0);
  await m.ProvisioningService.retry(job._id.toString(), SA());
  await drain([new m.ProvisioningWorker()], [t._id]);
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY', 'provisions cleanly afterwards');
});

test('fix 2: interrupted project creation (response lost) -> retry finds it, exactly one project', async () => {
  const t = await newTenant();
  await m.ProvisioningService.requestProvisioning(t._id, SA());
  // Atlas creates the project, but the response arrives after the client's 3 s timeout.
  mock.inject({ op: 'createProject', delayMs: 3500 });
  await drain([new m.ProvisioningWorker()], [t._id], 90_000);
  await new Promise((r) => setTimeout(r, 800)); // let the delayed request finish too
  const name = `insuraa-test-${t._id}`;
  assert.equal([...mock.projects.values()].filter((p) => p.name === name).length, 1, 'no duplicate project');
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY');
  const project = (await m.AtlasProject.findOne({ tenantId: t._id }).lean())!;
  assert.ok(project.ownershipVerifiedAt);
  assert.equal(mock.projects.get(project.atlasProjectId!)!.name, name);
});

test('fix 2: retry adopts a project from an earlier attempt only when its tags prove ownership', async () => {
  // An earlier attempt created it (with tags) but crashed before saving: adopted, not re-created.
  const t = await newTenant();
  const id = crypto.randomBytes(12).toString('hex');
  mock.projects.set(id, { id, name: `insuraa-test-${t._id}`, orgId: ORG, tags: [{ key: 'insuraaTenant', value: t._id.toString() }, { key: 'insuraaEnv', value: 'test' }] });
  const before = mock.requests.length;
  await m.ProvisioningService.requestProvisioning(t._id, SA());
  await drain([new m.ProvisioningWorker()], [t._id]);
  assert.ok(mock.requests.slice(before).some((r) => r.method === 'GET' && r.path === `/orgs/${ORG}/groups`), 'looked it up in the organization');
  assert.ok(!mock.requests.slice(before).some((r) => r.method === 'POST' && r.path === '/groups'), 'no second create');
  const project = (await m.AtlasProject.findOne({ tenantId: t._id }).lean())!;
  assert.equal(project.atlasProjectId, id);
  assert.equal(project.createdByInsuraa, false);
  assert.equal((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY');
});

test('fix 2: a same-named project without proof of ownership is never adopted or deleted', async () => {
  const t = await newTenant();
  const foreign = crypto.randomBytes(12).toString('hex');
  mock.projects.set(foreign, { id: foreign, name: `insuraa-test-${t._id}`, orgId: ORG, tags: [] });
  await m.ProvisioningService.requestProvisioning(t._id, SA());
  await drain([new m.ProvisioningWorker()], [t._id]);
  const job = await jobOf(t._id);
  assert.equal(job.status, 'FAILED_NEEDS_REVIEW');
  assert.equal(job.errorCode, 'PROJECT_OWNERSHIP_UNVERIFIED');
  assert.notEqual((await m.Tenant.findById(t._id).lean())!.infra.status, 'READY');
  assert.equal([...mock.clusters.values()].filter((c) => c.groupId === foreign).length, 0, 'nothing created inside it');
  await m.ProvisioningService.cleanup(job._id.toString(), SA());
  const cleaned = await drainCleanup(job._id);
  assert.equal(cleaned.cleanup.status, 'FAILED');
  assert.equal(cleaned.cleanup.errorCode, 'CLEANUP_OWNERSHIP_UNVERIFIED');
  assert.ok(mock.projects.has(foreign), 'the unverified project is left untouched');
  mock.projects.delete(foreign);
});

// Test change (registration phase): public signup was replaced by VERIFIED registration, which does
// provision (the same 10 steps; covered in registration.test.ts). What stays true and is checked
// here: nobody else can start provisioning (a client user, an unverified caller, a worker, a blocked
// Super Admin), and a client created without provisioning creates no Atlas resources by itself.
test('fix 3: only an active Super Admin (or a completed registration) can start provisioning', async () => {
  const projectsBefore = mock.projects.size;
  const jobsBefore = await m.ProvisioningJob.countDocuments({});
  const { tenant } = await m.runAsPlatform(() =>
    m.TenantService.createTenantWithOwner({ tenantName: 'Unprovisioned Co', owner: { name: 'Public Owner', email: 'public-signup@example.com', password: 'password123' }, enforceSingleTrial: true })
  );
  await drain([new m.ProvisioningWorker()], [tenant._id]);
  assert.equal(await m.ProvisioningJob.countDocuments({}), jobsBefore, 'no provisioning job');
  assert.equal(mock.projects.size, projectsBefore, 'no Atlas project');
  assert.equal(await m.AtlasProject.countDocuments({ tenantId: tenant._id }), 0);

  // The service refuses anyone but an active Super Admin (or a completed registration), whatever the caller.
  const owner = (await m.User.findOne({ email: 'public-signup@example.com' }).lean())!;
  const actors = [
    { kind: 'user' as const, id: owner._id.toString() },
    { kind: 'system' as const, id: 'signup' },
    { kind: 'system' as const, id: `registration:${new Types.ObjectId()}` },
    { kind: 'worker' as const, id: 'provisioning' },
    { kind: 'user' as const, id: 'not-an-id' },
  ];
  for (const actor of actors) await assert.rejects(m.ProvisioningService.requestProvisioning(tenant._id, actor), { code: 'PROVISIONING_NOT_ALLOWED' });
  const blocked = await m.runAsPlatform(() => m.User.create({ name: 'Blocked Admin', email: 'blocked-admin@example.com', password: 'password123', isSuperAdmin: true, status: 'blocked' }));
  await assert.rejects(m.ProvisioningService.requestProvisioning(tenant._id, { kind: 'user', id: blocked._id.toString() }), { code: 'PROVISIONING_NOT_ALLOWED' });
  assert.equal(await m.ProvisioningJob.countDocuments({}), jobsBefore);
});

test('fix 3: Super Admin client creation still provisions (owner invitation flow)', async () => {
  const { tenant, invitation, provisioning } = await m.TenantOnboardingService.createClient(
    { companyName: 'Admin Created Co', owner: { email: 'admin-created-owner@example.com' } } as never,
    { id: superAdminId, name: 'Platform Admin' }
  );
  assert.ok(invitation && provisioning?.jobId);
  const tenantId = new Types.ObjectId(String((tenant as { id?: string; _id?: unknown }).id ?? (tenant as { _id?: unknown })._id));
  await drain([new m.ProvisioningWorker()], [tenantId]);
  assert.equal((await m.Tenant.findById(tenantId).lean())!.infra.status, 'READY');
});

test('fix 4: cleanup waits for asynchronous cluster deletion before deleting the project; other clients untouched', async () => {
  // A healthy client whose resources must survive.
  const keep = await newTenant();
  await m.ProvisioningService.requestProvisioning(keep._id, SA());
  await drain([new m.ProvisioningWorker()], [keep._id]);
  const keepProject = (await m.AtlasProject.findOne({ tenantId: keep._id }).lean())!;

  // A client that failed after its cluster was created.
  const { t, job } = await failedTenant({ op: 'createDbUser', status: 403, errorCode: 'FORBIDDEN' });
  const pid = (await m.AtlasProject.findOne({ tenantId: t._id }).lean())!.atlasProjectId!;
  assert.ok(mock.clusters.has(`${pid}/insuraa-tenant`));

  const before = mock.requests.length;
  // A transient Atlas error that outlasts the client's own 3 retries (4 failures in a row).
  mock.inject({ op: 'deleteDbUser', status: 503, times: 4 });
  await m.ProvisioningService.cleanup(job._id.toString(), SA());
  await m.ProvisioningService.cleanup(job._id.toString(), SA()); // double click: same cleanup
  const w = new m.ProvisioningWorker();
  await w.tick(); // DELETE_DB_USER fails once (503) -> retry scheduled
  let current = (await m.ProvisioningJob.findById(job._id).lean())!;
  assert.equal(current.cleanup.status, 'IN_PROGRESS');
  assert.equal(current.cleanup.errorCode, 'ATLAS_UNAVAILABLE');
  await assert.rejects(m.ProvisioningService.retry(job._id.toString(), SA()), { code: 'CLEANUP_IN_PROGRESS' });
  await new Promise((r) => setTimeout(r, 150));
  await w.tick(); // deletes the user, requests cluster deletion, sees DELETING -> waits
  current = (await m.ProvisioningJob.findById(job._id).lean())!;
  assert.equal(current.cleanup.step, 'WAIT_CLUSTER_DELETED');
  assert.ok(mock.projects.has(pid), 'project kept while its cluster is still being deleted');
  assert.equal(mock.clusters.get(`${pid}/insuraa-tenant`)?.stateName, 'DELETING');

  const done = await drainCleanup(job._id);
  assert.equal(done.cleanup.status, 'COMPLETED');
  assert.ok(done.cleanup.completedAt);
  assert.ok(!mock.projects.has(pid) && !mock.clusters.has(`${pid}/insuraa-tenant`));
  const deletes = mock.requests.slice(before).filter((r) => r.method === 'DELETE');
  const clusterDelete = deletes.findIndex((r) => r.path.endsWith('/clusters/insuraa-tenant'));
  const projectDelete = deletes.findIndex((r) => r.path === `/groups/${pid}` && r.status === 204);
  assert.ok(clusterDelete >= 0 && projectDelete > clusterDelete, 'cluster deleted first, project after');
  assert.ok(deletes.every((r) => r.path.includes(pid)), "only this client's project was touched");
  assert.equal(await m.AtlasProject.countDocuments({ tenantId: t._id }), 0);
  assert.equal(await m.AtlasCluster.countDocuments({ tenantId: t._id }), 0);

  // The other client is untouched.
  assert.ok(mock.projects.has(keepProject.atlasProjectId!) && mock.clusters.has(`${keepProject.atlasProjectId}/insuraa-tenant`));
  assert.ok(await m.AtlasProject.exists({ _id: keepProject._id }));
  assert.equal((await m.Tenant.findById(keep._id).lean())!.infra.status, 'READY');

  // Cleanup is refused for completed (live) clients.
  const keepJob = await jobOf(keep._id);
  await assert.rejects(m.ProvisioningService.cleanup(keepJob._id.toString(), SA()), /need review/);
});

test('isolation check recognises refusals from self-managed MongoDB and from Atlas M0', async () => {
  const { isAuthorizationError } = await import('../../src/core/db/tenantDatabase.js');
  assert.ok(isAuthorizationError({ code: 13, codeName: 'Unauthorized', message: 'not authorized on x to execute command' }));
  // Atlas shared tier (M0) proxy, as seen on a real cluster.
  assert.ok(isAuthorizationError({ code: 8000, codeName: 'AtlasError', message: 'user is not allowed to do action [insert] on [insuraa_isolation_probe_ins.probe]' }));
  // Other failures are not proof of isolation.
  assert.ok(!isAuthorizationError({ code: 8000, codeName: 'AtlasError', message: 'bad auth : authentication failed' }));
  assert.ok(!isAuthorizationError({ code: 6, codeName: 'HostUnreachable', message: 'connection closed' }));
  assert.ok(!isAuthorizationError(null));
});
