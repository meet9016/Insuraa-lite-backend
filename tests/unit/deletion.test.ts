/**
 * Permanent client deletion (tenantDeletion.service.ts) with the mock Atlas (real auth-enabled
 * mongods per "cluster"). Checks that deletion happens ONLY after a Super Admin's typed confirmation
 * of a CLEANUP_ELIGIBLE client, removes exactly that client's project, cluster, database user,
 * records, data and access, survives errors and interruptions, and never touches another client.
 *
 * Test change (audit fixes): a deletion is now accepted only while a worker heartbeat is fresh, so
 * before() keeps one beating (like a running worker); the tests at the end cover the audit fixes
 * (provisioning eligibility, worker availability, resumable access removal, slot release, retention
 * re-check, step audit trail, Super Admin trial length).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { MockAtlas } from '../support/mockAtlasServer.js';

const ORG = 'cd'.repeat(12);
const CLIENT_ID = 'mdb_sa_id_deletiontest';
const SECRET = 'deletion-test-secret-1234';
const DAY = 86_400_000;
let rs: MongoMemoryReplSet;
let mock: MockAtlas;
let superAdmin: Types.ObjectId;
let seq = 0;
const m = {} as {
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  Deletion: typeof import('../../src/modules/platform/tenants/tenantDeletion.service.js');
  ProvisioningService: typeof import('../../src/modules/platform/atlas/provisioning.service.js');
  ProvisioningWorker: typeof import('../../src/jobs/provisioning.worker.js').ProvisioningWorker;
  ProvisioningJob: typeof import('../../src/modules/platform/atlas/provisioningJob.model.js').ProvisioningJob;
  AtlasProject: typeof import('../../src/modules/platform/atlas/atlasProject.model.js').AtlasProject;
  AtlasCluster: typeof import('../../src/modules/platform/atlas/atlasCluster.model.js').AtlasCluster;
  AtlasOrganization: typeof import('../../src/modules/platform/atlas/atlasOrganization.model.js').AtlasOrganization;
  Credential: typeof import('../../src/modules/platform/credentials/credential.model.js').Credential;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  Payment: typeof import('../../src/modules/platform/billing/payment.model.js').Payment;
  AuditLog: typeof import('../../src/modules/platform/audit/auditLog.model.js').AuditLog;
  tenantConnections: typeof import('../../src/core/db/tenantConnections.js').tenantConnections;
  legacyModels: typeof import('../../src/core/db/tenantModels.js').legacyModels;
  runWithContext: typeof import('../../src/core/context/requestContext.js').runWithContext;
  runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;
  runLifecycleJob: typeof import('../../src/jobs/lifecycle.job.js').runLifecycleJob;
  ensureEnvOrganization: typeof import('../../src/modules/platform/atlas/atlasClientFactory.js').ensureEnvOrganization;
  WorkerHeartbeat: typeof import('../../src/modules/platform/workers/workerHeartbeat.model.js').WorkerHeartbeat;
  helpers: typeof import('../../src/modules/platform/atlas/provisioning/helpers.js');
  removeAtlasResources: typeof import('../../src/modules/platform/atlas/provisioning/atlasRemoval.js').removeAtlasResources;
  SessionService: typeof import('../../src/modules/platform/sessions/session.service.js');
  Session: typeof import('../../src/modules/platform/sessions/session.model.js').Session;
  env: typeof import('../../src/config/env.js').env;
};
let heartbeat: NodeJS.Timeout | undefined;
/** A worker that is "running" (its heartbeat is fresh), as when the server runs with RUN_JOBS=true. */
const workerRunning = async () => {
  const w = new m.ProvisioningWorker();
  // Wait for the first heartbeat, so the next check already sees a running worker.
  await w.beat();
  heartbeat = setInterval(() => void w.beat(), 2000);
  heartbeat.unref();
};
const workerStopped = async () => {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = undefined;
  await m.WorkerHeartbeat.deleteMany({});
};
const SA = () => ({ kind: 'user' as const, id: superAdmin.toString() });

const tick = async (until: () => Promise<boolean>, timeoutMs = 60_000) => {
  const w = new m.ProvisioningWorker();
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await w.tick();
    if (await until()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out');
};

/** A provisioned (own M0) client with an owner, a customer in its own database, and its trial over. */
const provisionedClient = async (ownerEmail = `owner${++seq}@del.test`) => {
  const tenant = await m.runAsPlatform(() => m.TenantService.createTenantShell({ companyName: `Del Co ${++seq}` }, superAdmin));
  await m.ProvisioningService.requestProvisioning(tenant._id, SA());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'ACTIVE_TRIAL');
  const user = (await m.User.findOne({ email: ownerEmail })) ?? (await m.User.create({ name: 'Del Owner', email: ownerEmail, password: 'password123' }));
  await m.Membership.create({ userId: user._id, tenantId: tenant._id, role: 'owner', status: 'active', joinedAt: new Date() });
  await m.Tenant.updateOne({ _id: tenant._id }, { $set: { ownerUserId: user._id } });
  const fresh = (await m.Tenant.findById(tenant._id).lean())!;
  const models = await m.tenantConnections.getTenantModels(fresh);
  await m.runWithContext({ tenantId: tenant._id, userId: user._id }, async () => void (await models.Customer.create({ name: 'Kept Until Deleted', email: `c${seq}@x.in`, phone: '9000000000', createdBy: user._id })));
  return { tenant: fresh, user };
};
const makeEligible = (id: Types.ObjectId) =>
  m.Tenant.updateOne({ _id: id }, { $set: { 'lifecycle.state': 'CLEANUP_ELIGIBLE', 'lifecycle.trialEndsAt': new Date(Date.now() - 20 * DAY), 'lifecycle.retentionEndsAt': new Date(Date.now() - 6 * DAY) } });
const projectOf = async (id: Types.ObjectId) => (await m.AtlasProject.findOne({ tenantId: id }).lean())!.atlasProjectId!;

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mock = new MockAtlas({ clientId: CLIENT_ID, clientSecret: SECRET, orgIds: [ORG], clusterReadyAfterPolls: 2 });
  mock.byNameUnknownAs401 = true;
  const url = await mock.start();
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_deletion_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'mock',
    ATLAS_API_BASE_URL: url,
    ATLAS_ORG_ID: ORG,
    ATLAS_SERVICE_ACCOUNT_CLIENT_ID: CLIENT_ID,
    ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: SECRET,
    ATLAS_TENANT_ACCESS_CIDRS: '127.0.0.1/32',
    PROVISIONING_WORKER_INTERVAL_MS: '200',
    PROVISIONING_RETRY_BASE_MS: '50',
    ATLAS_HTTP_TIMEOUT_MS: '3000',
  });
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.Deletion = await import('../../src/modules/platform/tenants/tenantDeletion.service.js');
  m.ProvisioningService = await import('../../src/modules/platform/atlas/provisioning.service.js');
  m.ProvisioningWorker = (await import('../../src/jobs/provisioning.worker.js')).ProvisioningWorker;
  m.ProvisioningJob = (await import('../../src/modules/platform/atlas/provisioningJob.model.js')).ProvisioningJob;
  m.AtlasProject = (await import('../../src/modules/platform/atlas/atlasProject.model.js')).AtlasProject;
  m.AtlasCluster = (await import('../../src/modules/platform/atlas/atlasCluster.model.js')).AtlasCluster;
  m.AtlasOrganization = (await import('../../src/modules/platform/atlas/atlasOrganization.model.js')).AtlasOrganization;
  m.Credential = (await import('../../src/modules/platform/credentials/credential.model.js')).Credential;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.Payment = (await import('../../src/modules/platform/billing/payment.model.js')).Payment;
  m.AuditLog = (await import('../../src/modules/platform/audit/auditLog.model.js')).AuditLog;
  m.tenantConnections = (await import('../../src/core/db/tenantConnections.js')).tenantConnections;
  m.legacyModels = (await import('../../src/core/db/tenantModels.js')).legacyModels;
  ({ runWithContext: m.runWithContext, runAsPlatform: m.runAsPlatform } = await import('../../src/core/context/requestContext.js'));
  m.runLifecycleJob = (await import('../../src/jobs/lifecycle.job.js')).runLifecycleJob;
  m.ensureEnvOrganization = (await import('../../src/modules/platform/atlas/atlasClientFactory.js')).ensureEnvOrganization;
  m.WorkerHeartbeat = (await import('../../src/modules/platform/workers/workerHeartbeat.model.js')).WorkerHeartbeat;
  m.helpers = await import('../../src/modules/platform/atlas/provisioning/helpers.js');
  m.removeAtlasResources = (await import('../../src/modules/platform/atlas/provisioning/atlasRemoval.js')).removeAtlasResources;
  m.SessionService = await import('../../src/modules/platform/sessions/session.service.js');
  m.Session = (await import('../../src/modules/platform/sessions/session.model.js')).Session;
  m.env = (await import('../../src/config/env.js')).env;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  await m.ensureEnvOrganization();
  superAdmin = (await m.User.create({ name: 'SA', email: 'sa@del.test', password: 'password123', isSuperAdmin: true }))._id;
  await workerRunning();
});

after(async () => {
  await workerStopped();
  await m.tenantConnections.closeAll();
  await mongoose.disconnect();
  await mock.stop();
  await rs.stop({ doCleanup: true, force: true });
});

test('refused unless CLEANUP_ELIGIBLE, never converted, no payment pending, and the name is typed exactly', async () => {
  const { tenant } = await provisionedClient();
  const id = tenant._id.toString();
  await assert.rejects(m.Deletion.request(id, tenant.name, superAdmin.toString()), { code: 'NOT_CLEANUP_ELIGIBLE' }, 'active trial');
  await m.Tenant.updateOne({ _id: tenant._id }, { $set: { 'lifecycle.state': 'TRIAL_EXPIRED', 'lifecycle.retentionEndsAt': new Date(Date.now() + 5 * DAY) } });
  await assert.rejects(m.Deletion.request(id, tenant.name, superAdmin.toString()), { code: 'NOT_CLEANUP_ELIGIBLE' }, 'still in its retention period');
  await makeEligible(tenant._id);
  await assert.rejects(m.Deletion.request(id, 'wrong name', superAdmin.toString()), { code: 'CONFIRMATION_MISMATCH' });
  await m.Payment.create({ tenantId: tenant._id, amountInPaise: 100, status: 'pending', gateway: 'manual' });
  await assert.rejects(m.Deletion.request(id, tenant.name, superAdmin.toString()), { code: 'PAYMENT_IN_PROGRESS' });
  await m.Payment.deleteMany({ tenantId: tenant._id });
  await m.Tenant.updateOne({ _id: tenant._id }, { $set: { 'lifecycle.convertedAt': new Date() } });
  await assert.rejects(m.Deletion.request(id, tenant.name, superAdmin.toString()), { code: 'CLIENT_CONVERTED' }, 'a client that paid is never deleted');
  assert.ok(mock.projects.has(await projectOf(tenant._id)), 'nothing was deleted');
});

test('never automatic: eligible clients stay eligible through the lifecycle job and the worker', async () => {
  const { tenant } = await provisionedClient();
  await makeEligible(tenant._id);
  await m.runLifecycleJob();
  await new m.ProvisioningWorker().tick();
  assert.equal((await m.Tenant.findById(tenant._id).lean())!.lifecycle.state, 'CLEANUP_ELIGIBLE');
  assert.ok(mock.projects.has(await projectOf(tenant._id)));
});

test('confirmed deletion removes exactly this client (Atlas, records, data, access); others untouched', async () => {
  const keep = await provisionedClient('shared-person@del.test'); // this person also works for the deleted client
  const gone = await provisionedClient();
  await m.Membership.create({ userId: keep.user._id, tenantId: gone.tenant._id, role: 'staff', status: 'active', joinedAt: new Date() });
  const pid = await projectOf(gone.tenant._id);
  const keepPid = await projectOf(keep.tenant._id);
  const orgBefore = (await m.AtlasOrganization.findOne({ atlasOrgId: ORG }).lean())!.projectCount;
  await makeEligible(gone.tenant._id);

  // Two Super Admins confirm at the same moment: one deletion.
  const both = await Promise.allSettled([m.Deletion.request(gone.tenant._id.toString(), gone.tenant.name, superAdmin.toString()), m.Deletion.request(gone.tenant._id.toString(), gone.tenant.name.toUpperCase(), superAdmin.toString())]);
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.code, 'DELETION_ALREADY_STARTED');

  mock.inject({ op: 'deleteDbUser', status: 503, times: 4 }); // a temporary Atlas outage on the way
  await tick(async () => (await m.Tenant.findById(gone.tenant._id).lean())!.lifecycle.state === 'DELETED');

  // Atlas: the project and its cluster are gone; the other client's are not.
  assert.ok(!mock.projects.has(pid) && ![...mock.clusters.values()].some((c) => c.groupId === pid));
  assert.ok(mock.projects.has(keepPid) && [...mock.clusters.values()].some((c) => c.groupId === keepPid));
  // Insuraa's records.
  assert.equal(await m.AtlasProject.countDocuments({ tenantId: gone.tenant._id }), 0);
  assert.equal(await m.AtlasCluster.countDocuments({ tenantId: gone.tenant._id }), 0);
  assert.equal(await m.Credential.countDocuments({ ownerId: gone.tenant._id.toString() }), 0);
  assert.equal((await m.AtlasOrganization.findOne({ atlasOrgId: ORG }).lean())!.projectCount, orgBefore - 1, 'project slot released');
  // Access: memberships removed; the owner (only this company) loses the account; the shared person keeps theirs.
  assert.equal(await m.Membership.countDocuments({ tenantId: gone.tenant._id }), 0);
  assert.equal(await m.User.countDocuments({ _id: gone.user._id }), 0);
  assert.ok(await m.User.exists({ _id: keep.user._id }));
  // Tombstone and audit.
  const tomb = (await m.Tenant.findById(gone.tenant._id).lean())!;
  assert.equal(tomb.contact.address ?? null, null);
  assert.ok(tomb.lifecycle.deletion?.completedAt);
  assert.deepEqual(tomb.lifecycle.history!.slice(-2).map((h) => h.to), ['DELETION_IN_PROGRESS', 'DELETED']);
  assert.ok(await m.AuditLog.exists({ action: 'tenant.deletion.requested', resourceId: gone.tenant._id.toString(), 'actor.id': superAdmin.toString() }));
  assert.ok(await m.AuditLog.exists({ action: 'tenant.deletion.step_failed', resourceId: gone.tenant._id.toString() }), 'the outage is in the audit log');
  assert.ok(await m.AuditLog.exists({ action: 'tenant.deleted', resourceId: gone.tenant._id.toString() }));
  // The other client still works with its own data.
  const keepModels = await m.tenantConnections.getTenantModels((await m.Tenant.findById(keep.tenant._id).lean())!);
  assert.equal(await m.runWithContext({ tenantId: keep.tenant._id }, async () => await keepModels.Customer.countDocuments({})), 1);
  assert.equal((await m.Tenant.findById(keep.tenant._id).lean())!.lifecycle.state, 'ACTIVE_TRIAL');
});

test('a deletion that stops on an error waits for "Retry deletion", then finishes', async () => {
  const { tenant } = await provisionedClient();
  await makeEligible(tenant._id);
  await m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString());
  mock.inject({ op: 'deleteCluster', status: 403, errorCode: 'FORBIDDEN' });
  await tick(async () => {
    const t = (await m.Tenant.findById(tenant._id).lean())!;
    return t.lifecycle.deletion?.nextAttemptAt === null && !!t.lifecycle.deletion?.errorCode;
  });
  const stopped = (await m.Tenant.findById(tenant._id).lean())!;
  assert.equal(stopped.lifecycle.state, 'DELETION_IN_PROGRESS');
  assert.equal(stopped.lifecycle.deletion?.errorCode, 'ATLAS_FORBIDDEN');
  assert.equal(stopped.lifecycle.deletion?.step, 'DELETE_CLUSTER', 'progress kept');
  await assert.rejects(m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), { code: 'DELETION_ALREADY_STARTED' });
  await m.Deletion.retry(tenant._id.toString(), superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'DELETED');
});

test('a shared-database client: only its own rows are deleted', async () => {
  const mk = (n: number) => m.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: `Shared Co ${n}`, owner: { name: 'Shared', email: `shared${n}@del.test`, password: 'password123' }, enforceSingleTrial: false }));
  const a = (await mk(++seq)).tenant;
  const b = (await mk(++seq)).tenant;
  const models = m.legacyModels();
  const userId = new Types.ObjectId();
  for (const t of [a, b]) await m.runWithContext({ tenantId: t._id, userId }, async () => void (await models.Customer.create({ name: 'Row', email: `r${t._id}@x.in`, phone: '9000000001', createdBy: userId })));
  await makeEligible(a._id);
  await m.Deletion.request(a._id.toString(), a.name, superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(a._id).lean())!.lifecycle.state === 'DELETED');
  const count = (id: Types.ObjectId) => m.runWithContext({ tenantId: id, userId }, async () => await models.Customer.countDocuments({}));
  assert.equal(await count(a._id), 0);
  assert.equal(await count(b._id), 1, 'the other shared-database client keeps its data');
});


// ---------------------------------------------------------------------------------------------
// Audit fixes
// ---------------------------------------------------------------------------------------------

const legacyClient = async () =>
  (await m.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: `Legacy Co ${++seq}`, owner: { name: 'Legacy', email: `legacy${seq}@del.test`, password: 'password123' }, enforceSingleTrial: false }))).tenant;
const projectsTaggedFor = (id: Types.ObjectId) => [...mock.projects.values()].filter((p) => (p.tags ?? []).some((t: { key: string; value: string }) => t.key === 'insuraaTenant' && t.value === id.toString())).length;
const orgCount = async () => (await m.AtlasOrganization.findOne({ atlasOrgId: ORG }).lean())!.projectCount;

test('#1 provisioning is refused for a client being deleted or deleted (request and retry); no Atlas call', async () => {
  // DELETION_IN_PROGRESS (a shared-database client, the case the audit found).
  const a = await legacyClient();
  await makeEligible(a._id);
  await m.Deletion.request(a._id.toString(), a.name, superAdmin.toString());
  await assert.rejects(m.ProvisioningService.requestProvisioning(a._id, SA()), { code: 'PROVISIONING_NOT_ALLOWED' }, 'being deleted');
  await tick(async () => (await m.Tenant.findById(a._id).lean())!.lifecycle.state === 'DELETED');
  // DELETED.
  const projectsBefore = mock.projects.size;
  await assert.rejects(m.ProvisioningService.requestProvisioning(a._id, SA()), { code: 'PROVISIONING_NOT_ALLOWED' }, 'deleted');
  assert.equal(await m.ProvisioningJob.countDocuments({ tenantId: a._id }), 0, 'no job opened');
  // retry() of an old failed job of a deleted client.
  const job = await m.ProvisioningJob.create({ tenantId: a._id, type: 'PROVISION_TENANT', idempotencyKey: `old-${a._id}`, status: 'PENDING', environment: 'test', nextRetryAt: new Date(Date.now() + 3_600_000) });
  job.status = 'FAILED_NEEDS_REVIEW';
  await job.save();
  await assert.rejects(m.ProvisioningService.retry(job._id.toString(), SA()), { code: 'PROVISIONING_NOT_ALLOWED' }, 'retry for a deleted client');
  // Even a job that reaches the worker some other way never calls Atlas for a deleted client.
  const sneaky = await m.ProvisioningJob.create({ tenantId: a._id, type: 'PROVISION_TENANT', idempotencyKey: `sneaky-${a._id}`, status: 'PENDING', environment: 'test' });
  await new m.ProvisioningWorker().tick();
  const stopped = (await m.ProvisioningJob.findById(sneaky._id).lean())!;
  assert.equal(stopped.status, 'FAILED_NEEDS_REVIEW');
  assert.equal(stopped.errorCode, 'TENANT_NOT_ELIGIBLE');
  assert.equal(mock.projects.size, projectsBefore, 'no Atlas project created');
  assert.equal((await m.Tenant.findById(a._id).lean())!.lifecycle.state, 'DELETED', 'an old job never brings a deleted client back');
});

test('#1 an eligible shared-database client can still be provisioned', async () => {
  const c = await legacyClient();
  const { created } = await m.ProvisioningService.requestProvisioning(c._id, SA());
  assert.ok(created);
  await tick(async () => (await m.ProvisioningJob.findOne({ tenantId: c._id }).lean())!.status === 'COMPLETED');
  assert.equal(projectsTaggedFor(c._id), 1);
  assert.equal((await m.Tenant.findById(c._id).lean())!.infra.migration?.status, 'READY_TO_MIGRATE');
});

test('#1 provisioning and deletion requested at the same moment: the client ends DELETED with nothing left in Atlas', async () => {
  for (let round = 0; round < 3; round++) {
    const c = await legacyClient();
    await makeEligible(c._id);
    // makeEligible ends the trial, so provisioning is refused by state anyway; open the race on the
    // job itself: the deletion is accepted while a job sneaks in through the registry.
    const countBefore = await orgCount();
    const [prov, del] = await Promise.allSettled([
      m.ProvisioningJob.create({ tenantId: c._id, type: 'PROVISION_TENANT', idempotencyKey: `race-${c._id}`, status: 'PENDING', environment: 'test' }),
      m.Deletion.request(c._id.toString(), c.name, superAdmin.toString()),
    ]);
    assert.equal(prov.status, 'fulfilled');
    if (del.status === 'rejected') {
      assert.equal(del.reason.code, 'PROVISIONING_IN_PROGRESS', 'the deletion saw the job');
      continue;
    }
    await tick(async () => (await m.Tenant.findById(c._id).lean())!.lifecycle.state === 'DELETED');
    assert.equal(projectsTaggedFor(c._id), 0, 'no Atlas project left for the deleted client');
    assert.equal(await m.AtlasProject.countDocuments({ tenantId: c._id }), 0);
    assert.equal(await orgCount(), countBefore, 'project slots balance out');
  }
  // Through the services: a job opened while the trial was running, the trial then ended and the
  // retention passed before the worker ran it. The worker stops it before any Atlas call, and the
  // deletion (refused while the job was active) then goes ahead with nothing created in Atlas.
  const d = await legacyClient();
  const projectsBefore = mock.projects.size;
  await m.ProvisioningService.requestProvisioning(d._id, SA());
  await makeEligible(d._id);
  await assert.rejects(m.Deletion.request(d._id.toString(), d.name, superAdmin.toString()), { code: 'PROVISIONING_IN_PROGRESS' });
  await new m.ProvisioningWorker().tick();
  assert.equal((await m.ProvisioningJob.findOne({ tenantId: d._id }).lean())!.errorCode, 'TENANT_NOT_ELIGIBLE');
  assert.equal(mock.projects.size, projectsBefore, 'no Atlas call for a client whose trial is over');
  await m.Deletion.request(d._id.toString(), d.name, superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(d._id).lean())!.lifecycle.state === 'DELETED');
  assert.equal(projectsTaggedFor(d._id), 0);
});

test('#2 no running worker: deletion refused, state and sessions unchanged (RUN_JOBS=false / PROVISIONING_MODE=off / stale / stopped)', async () => {
  const { tenant, user } = await provisionedClient();
  await makeEligible(tenant._id);
  const { session } = await m.SessionService.create(user._id, 'tenant', {});
  const unchanged = async (label: string) => {
    const t = (await m.Tenant.findById(tenant._id).lean())!;
    assert.equal(t.lifecycle.state, 'CLEANUP_ELIGIBLE', `${label}: state unchanged`);
    assert.ok(!t.lifecycle.deletion?.requestedAt, `${label}: no deletion recorded`);
    assert.equal((await m.Session.findById(session._id).lean())!.revokedAt, null, `${label}: sessions not ended`);
  };
  try {
    // RUN_JOBS=false everywhere: no worker was ever started, so there is no heartbeat.
    await workerStopped();
    await assert.rejects(m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), { code: 'DELETION_WORKER_UNAVAILABLE', statusCode: 503 });
    await unchanged('no worker');
    // PROVISIONING_MODE=off: start() returns without running (and without a heartbeat).
    const mode = m.env.PROVISIONING_MODE;
    (m.env as { PROVISIONING_MODE: string }).PROVISIONING_MODE = 'off';
    const offWorker = new m.ProvisioningWorker();
    await offWorker.start();
    await offWorker.beat();
    (m.env as { PROVISIONING_MODE: string }).PROVISIONING_MODE = mode;
    await assert.rejects(m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), { code: 'DELETION_WORKER_UNAVAILABLE' });
    await unchanged('mode off');
    // A crashed worker: its last heartbeat is old.
    await m.WorkerHeartbeat.create({ _id: 'crashed-worker', role: 'provisioning', environment: 'test', provisioningMode: 'mock', startedAt: new Date(Date.now() - 3_600_000), beatAt: new Date(Date.now() - 60_000) });
    await assert.rejects(m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), { code: 'DELETION_WORKER_UNAVAILABLE' });
    await unchanged('stale heartbeat');
    // A worker that stopped: stop() removes its heartbeat first.
    const w = new m.ProvisioningWorker();
    await w.beat();
    assert.ok(await m.WorkerHeartbeat.exists({ _id: w.id }));
    await w.stop();
    assert.ok(!(await m.WorkerHeartbeat.exists({ _id: w.id })));
    await assert.rejects(m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), { code: 'DELETION_WORKER_UNAVAILABLE' });
    await unchanged('stopped worker');
    // Super Admin sees whether a worker runs.
    assert.equal((await m.TenantService.detail(tenant._id.toString())).lifecycle.deletionWorker.available, false);

    // A worker stopping WHILE the deletion is submitted: either refused with nothing changed, or
    // accepted and kept in the database until a worker runs again (then it completes).
    const racer = new m.ProvisioningWorker();
    await racer.beat();
    const [res] = await Promise.allSettled([m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), racer.stop()]);
    if (res.status === 'rejected') {
      assert.equal(res.reason.code, 'DELETION_WORKER_UNAVAILABLE');
      await unchanged('worker stopped first');
    } else {
      assert.equal((await m.Tenant.findById(tenant._id).lean())!.lifecycle.state, 'DELETION_IN_PROGRESS');
    }
  } finally {
    await m.WorkerHeartbeat.deleteMany({});
    await workerRunning();
  }
  // With a worker running: accepted, and the worker completes it (also a deletion accepted above).
  assert.equal((await m.TenantService.detail(tenant._id.toString())).lifecycle.deletionWorker.available, true);
  if ((await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'CLEANUP_ELIGIBLE') await m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'DELETED');
});

test('#5 access removal resumes after an interruption: no orphaned accounts, shared people kept', async () => {
  const c = await legacyClient();
  const owner = (await m.Membership.findOne({ tenantId: c._id }).lean())!.userId;
  const other = await legacyClient();
  const shared = await m.User.create({ name: 'Two Companies', email: `two${++seq}@del.test`, password: 'password123' });
  await m.Membership.create({ userId: shared._id, tenantId: c._id, role: 'staff', status: 'active', joinedAt: new Date() });
  await m.Membership.create({ userId: shared._id, tenantId: other._id, role: 'staff', status: 'active', joinedAt: new Date() });
  // A run that stopped right after removing the memberships (the step's member list was saved).
  await m.Tenant.updateOne(
    { _id: c._id },
    { $set: { 'lifecycle.state': 'DELETION_IN_PROGRESS', 'lifecycle.deletion': { requestedAt: new Date(), step: 'REMOVE_ACCESS', attempts: 0, errorCode: null, nextAttemptAt: new Date(), completedAt: null, lease: { owner: null, expiresAt: null }, memberUserIds: [owner, shared._id] } } }
  );
  await m.Membership.deleteMany({ tenantId: c._id });
  await tick(async () => (await m.Tenant.findById(c._id).lean())!.lifecycle.state === 'DELETED');
  assert.equal(await m.User.countDocuments({ _id: owner }), 0, 'the owner (only this company) is removed although the membership was already gone');
  assert.ok(await m.User.exists({ _id: shared._id }), 'the person who also works for another company keeps the account');
  assert.equal(await m.Membership.countDocuments({ tenantId: other._id, userId: shared._id }), 1);
});

test('#9 a project slot is given back once: repeated, concurrent, interrupted and retried releases', async () => {
  const { tenant } = await provisionedClient();
  const before = await orgCount();
  const results = await Promise.all([m.helpers.releaseTenantSlots(tenant._id), m.helpers.releaseTenantSlots(tenant._id), m.helpers.releaseTenantSlots(tenant._id)]);
  assert.equal(results.reduce((a, b) => a + b, 0), 1, 'concurrent: one release');
  assert.equal(await orgCount(), before - 1);
  assert.equal(await m.helpers.releaseTenantSlots(tenant._id), 0, 'repeated: nothing more');
  assert.equal(await orgCount(), before - 1);
  // Undo the test release so the real deletion below starts from the normal situation.
  await m.ProvisioningJob.updateMany({ tenantId: tenant._id }, { $set: { slotReleasedAt: null } });
  await m.AtlasOrganization.updateOne({ atlasOrgId: ORG }, { $inc: { projectCount: 1 } });

  await makeEligible(tenant._id);
  await m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'DELETED');
  assert.equal(await orgCount(), before - 1, 'the deletion released it once');
  // Interrupted after Atlas was cleared (CLEAR_REGISTRY runs again on retry): no second release.
  const outcome = await m.removeAtlasResources({ tenantId: tenant._id, step: 'CLEAR_REGISTRY', setStep: async () => undefined, stillOwner: async () => true, startedAt: new Date(), timeoutMs: 60_000, includeReadyClient: true });
  assert.equal(outcome, 'done');
  assert.equal(await orgCount(), before - 1, 'a retried CLEAR_REGISTRY changes nothing');
});

test('#11 deletion re-checks the retention period from the trial end date', async () => {
  const { tenant } = await provisionedClient();
  // Marked CLEANUP_ELIGIBLE, but the trial ended only 3 days ago (retention is 14 days).
  await m.Tenant.updateOne({ _id: tenant._id }, { $set: { 'lifecycle.state': 'CLEANUP_ELIGIBLE', 'lifecycle.trialEndsAt': new Date(Date.now() - 3 * DAY), 'lifecycle.retentionEndsAt': new Date(Date.now() - DAY) } });
  await assert.rejects(m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), { code: 'RETENTION_NOT_ENDED' });
  // Stored retention end still in the future.
  await m.Tenant.updateOne({ _id: tenant._id }, { $set: { 'lifecycle.trialEndsAt': new Date(Date.now() - 20 * DAY), 'lifecycle.retentionEndsAt': new Date(Date.now() + DAY) } });
  await assert.rejects(m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), { code: 'RETENTION_NOT_ENDED' });
  // No trial end date at all (can't prove retention is over): refused.
  await m.Tenant.updateOne({ _id: tenant._id }, { $set: { 'lifecycle.trialEndsAt': null, 'lifecycle.retentionEndsAt': null } });
  await assert.rejects(m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString()), { code: 'RETENTION_NOT_ENDED' });
  assert.equal((await m.Tenant.findById(tenant._id).lean())!.lifecycle.state, 'CLEANUP_ELIGIBLE');
});

test('#12 every deletion step is in the client audit trail shown to Super Admin', async () => {
  const { tenant } = await provisionedClient();
  await makeEligible(tenant._id);
  mock.inject({ op: 'deleteDbUser', status: 503, times: 4 }); // beyond the client's own retries: a failed step
  await m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'DELETED');
  const trail = await m.TenantService.auditTrail(tenant._id.toString(), 'deletion', 100);
  const actions = trail.map((e) => e.action);
  assert.ok(actions.includes('tenant.deletion.requested') && actions.includes('tenant.deleted') && actions.includes('tenant.deletion.step_failed'));
  const steps = trail.filter((e) => e.action === 'tenant.deletion.step_completed').map((e) => e.metadata.step).reverse();
  assert.deepEqual(steps, ['VERIFY_OWNERSHIP', 'DELETE_DB_USER', 'DELETE_CLUSTER', 'WAIT_CLUSTER_DELETED', 'DELETE_PROJECT', 'CLEAR_REGISTRY', 'DELETE_SHARED_DATA', 'REMOVE_ACCESS']);
  const requested = trail.find((e) => e.action === 'tenant.deletion.requested')!;
  assert.equal(requested.actor.name, 'SA', 'who confirmed it');
  assert.ok(trail.every((e) => !JSON.stringify(e).match(/password|secret/i)), 'no secrets');
  // Only this client's entries.
  assert.ok(trail.every((e) => e.id) && (await m.TenantService.auditTrail(new Types.ObjectId().toString(), 'all').catch((e) => e.statusCode)) === 404);
});

test('#10 a Super Admin-created client gets the trial length chosen at creation, counted from READY', async () => {
  const tenant = await m.runAsPlatform(() => m.TenantService.createTenantShell({ companyName: `Long Trial ${++seq}`, trialDays: 14 }, superAdmin));
  assert.equal((await m.Tenant.findById(tenant._id).lean())!.lifecycle.trialStartedAt ?? null, null, 'not started before READY');
  await m.ProvisioningService.requestProvisioning(tenant._id, SA());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'ACTIVE_TRIAL');
  const lc = (await m.Tenant.findById(tenant._id).lean())!.lifecycle;
  assert.equal(Math.round((lc.trialEndsAt!.getTime() - lc.trialStartedAt!.getTime()) / DAY), 14);
  assert.ok(lc.trialStartedAt!.getTime() >= (await m.Tenant.findById(tenant._id).lean())!.infra.readyAt!.getTime() - 1000);
  // Default stays TRIAL_DAYS (7).
  const plain = await m.runAsPlatform(() => m.TenantService.createTenantShell({ companyName: `Default Trial ${++seq}` }, superAdmin));
  await m.ProvisioningService.requestProvisioning(plain._id, SA());
  await tick(async () => (await m.Tenant.findById(plain._id).lean())!.lifecycle.state === 'ACTIVE_TRIAL');
  const lc7 = (await m.Tenant.findById(plain._id).lean())!.lifecycle;
  assert.equal(Math.round((lc7.trialEndsAt!.getTime() - lc7.trialStartedAt!.getTime()) / DAY), 7);
});

test('a project already deleted in Atlas (by-ID lookup refused with 403, like real Atlas): deletion still finishes', async () => {
  const { tenant } = await provisionedClient();
  const pid = await projectOf(tenant._id);
  // Someone deleted the project (and its cluster) directly in Atlas.
  mock.projects.delete(pid);
  for (const [key, c] of [...mock.clusters]) {
    if (c.groupId !== pid) continue;
    await c.server?.stop({ doCleanup: true, force: true }).catch(() => undefined); // its local mongod too
    mock.clusters.delete(key);
  }
  await makeEligible(tenant._id);
  mock.inject({ op: 'getProjectById', status: 403, errorCode: 'USER_CANNOT_ACCESS_GROUP', times: 20 });
  await m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'DELETED');
  mock.clearFailures();
  assert.equal(await m.AtlasProject.countDocuments({ tenantId: tenant._id }), 0, 'Insuraa records cleared');
});

test('by-ID lookup refused but the project is still in the organization: ownership checked and everything deleted', async () => {
  const { tenant } = await provisionedClient();
  const pid = await projectOf(tenant._id);
  await makeEligible(tenant._id);
  mock.inject({ op: 'getProjectById', status: 403, errorCode: 'USER_CANNOT_ACCESS_GROUP' });
  await m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'DELETED');
  assert.ok(!mock.projects.has(pid) && ![...mock.clusters.values()].some((c) => c.groupId === pid), 'project and cluster deleted');
});

test('a real Atlas permission problem stops at step 1 with Atlas\'s reason in the audit trail; nothing deleted', async () => {
  const { tenant } = await provisionedClient();
  const pid = await projectOf(tenant._id);
  await makeEligible(tenant._id);
  mock.inject({ op: 'getProjectById', status: 403, errorCode: 'IP_ADDRESS_NOT_ON_ACCESS_LIST' }, { op: 'listOrgProjects', status: 403, errorCode: 'IP_ADDRESS_NOT_ON_ACCESS_LIST' });
  await m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString());
  await tick(async () => {
    const t = (await m.Tenant.findById(tenant._id).lean())!;
    return t.lifecycle.deletion?.nextAttemptAt === null && !!t.lifecycle.deletion?.errorCode;
  });
  const stopped = (await m.Tenant.findById(tenant._id).lean())!;
  assert.equal(stopped.lifecycle.deletion?.errorCode, 'ATLAS_FORBIDDEN');
  assert.equal(stopped.lifecycle.deletion?.step, 'VERIFY_OWNERSHIP');
  assert.ok(mock.projects.has(pid), 'nothing deleted');
  const failed = (await m.TenantService.auditTrail(tenant._id.toString(), 'deletion', 100)).find((e) => e.action === 'tenant.deletion.step_failed')!;
  assert.equal((failed.metadata.atlas as { code?: string }).code, 'IP_ADDRESS_NOT_ON_ACCESS_LIST');
  await m.Deletion.retry(tenant._id.toString(), superAdmin.toString());
  await tick(async () => (await m.Tenant.findById(tenant._id).lean())!.lifecycle.state === 'DELETED');
});

test('"Retry deletion" a day after the request gets a fresh time limit (no instant CLEANUP_TIMEOUT)', async () => {
  const { tenant } = await provisionedClient();
  await makeEligible(tenant._id);
  mock.inject({ op: 'getProjectById', status: 403, errorCode: 'IP_ADDRESS_NOT_ON_ACCESS_LIST' }, { op: 'listOrgProjects', status: 403, errorCode: 'IP_ADDRESS_NOT_ON_ACCESS_LIST' });
  await m.Deletion.request(tenant._id.toString(), tenant.name, superAdmin.toString());
  await tick(async () => {
    const t = (await m.Tenant.findById(tenant._id).lean())!;
    return t.lifecycle.deletion?.nextAttemptAt === null && !!t.lifecycle.deletion?.errorCode;
  });
  // The Super Admin comes back a day later (the request is older than the 6-hour limit).
  const dayAgo = new Date(Date.now() - DAY);
  await m.Tenant.updateOne({ _id: tenant._id }, { $set: { 'lifecycle.deletion.requestedAt': dayAgo, 'lifecycle.deletion.runStartedAt': dayAgo } });
  await m.Deletion.retry(tenant._id.toString(), superAdmin.toString());
  await tick(async () => {
    const t = (await m.Tenant.findById(tenant._id).lean())!;
    assert.notEqual(t.lifecycle.deletion?.errorCode, 'CLEANUP_TIMEOUT');
    return t.lifecycle.state === 'DELETED';
  });
});
