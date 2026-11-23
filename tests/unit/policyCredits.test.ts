/**
 * Policy credits (policyCredits.service.ts) end to end in-process: real Express app, in-memory
 * MongoDB replica set (transactions), the local mock OpenAI and the real extraction worker.
 *
 * Covers: plan credits on purchase (Silver 1,000 / Gold 5,000), the plan limit, allocating to agents
 * (never more than is free, never below what an agent used, released credits back to the company),
 * agents limited to their allocation, company users limited to what no agent holds, refunds to
 * whoever paid, parallel uploads and allocations never overshooting, agents unable to change
 * allocations, tenant isolation, and an agent saving a policy from their own upload (assigned to them).
 */
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { MockOpenAI } from '../support/mockOpenAI.js';
import { textPdf } from '../support/makePdfs.js';

let rs: MongoMemoryReplSet;
let mock: MockOpenAI;
let server: Server;
let base = '';
let tmpDir = '';
let seq = 0;
const m = {} as {
  createApp: typeof import('../../src/app.js').createApp;
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  AuthService: typeof import('../../src/modules/auth/auth.service.js');
  BillingService: typeof import('../../src/modules/platform/billing/billing.service.js');
  PolicyCredits: typeof import('../../src/modules/platform/extractions/policyCredits.service.js');
  withTransaction: typeof import('../../src/core/db/transaction.js').withTransaction;
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  Plan: typeof import('../../src/modules/platform/plans/plan.model.js').Plan;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  ExtractionWorker: typeof import('../../src/jobs/extraction.worker.js').ExtractionWorker;
  LocalDiskStore: typeof import('../../src/modules/platform/extractions/storage/localDiskStore.js').LocalDiskStore;
  setTempFileStore: typeof import('../../src/modules/platform/extractions/storage/localDiskStore.js').setTempFileStore;
  runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;
};

type Who = { token: string; tid: string; tenantId: Types.ObjectId; userId: Types.ObjectId; membershipId: Types.ObjectId };

const signIn = async (email: string) => (await m.AuthService.login({ email, password: 'password123' }, {})).result as { tokens: { accessToken: string } };

/** A new company (trial) with its owner signed in. */
const company = async (): Promise<Who> => {
  const email = `credits${++seq}@example.com`;
  const { tenant, owner } = await m.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: `Credit Co ${seq}`, owner: { name: 'Credit Owner', email, password: 'password123' }, enforceSingleTrial: false }));
  const membership = (await m.Membership.findOne({ tenantId: tenant._id, userId: owner._id }).lean())!;
  return { token: (await signIn(email)).tokens.accessToken, tid: tenant._id.toString(), tenantId: tenant._id, userId: owner._id, membershipId: membership._id };
};
/** Another member of the same company: an agent login, or a staff user. */
const member = async (of: Who, role: 'agent' | 'staff', name = role === 'agent' ? 'Agent' : 'Staff'): Promise<Who> => {
  const email = `${role}${++seq}@example.com`;
  const user = await m.User.create({ name: `${name} ${seq}`, email, password: 'password123' });
  const membership = await m.Membership.create({ userId: user._id, tenantId: of.tenantId, role, status: 'active', joinedAt: new Date() });
  return { ...of, token: (await signIn(email)).tokens.accessToken, userId: user._id, membershipId: membership._id };
};

/** Puts the company on a yearly plan with `credits` policy credits. */
const buyPlan = async (who: Who, credits: number | null) => {
  const plan = await m.Plan.create({ code: `credits_plan_${++seq}`, name: `Plan ${seq}`, priceInPaise: 100, interval: 'year', limits: { maxUsers: null, policyCredits: credits } });
  await m.runAsPlatform(() => m.BillingService.activatePlan({ tenantId: who.tenantId, planId: plan._id, gateway: 'manual' }));
  return plan;
};

const api = async (who: Who, method: string, p: string, body?: unknown) => {
  const res = await fetch(`${base}/api/v1/app${p}`, { method, headers: { Authorization: `Bearer ${who.token}`, 'X-Tenant-Id': who.tid, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: (await res.json()) as { data?: any; code?: string; message?: string } };
};
const allocate = (owner: Who, agent: Who, allocated: number) => api(owner, 'PUT', `/policy-credits/agents/${agent.membershipId}`, { allocated });
const upload = async (who: Who) => {
  const fd = new FormData();
  fd.append('file', new Blob([await textPdf(2)], { type: 'application/pdf' }), 'policy.pdf');
  const res = await fetch(`${base}/api/v1/app/policy-extractions`, { method: 'POST', headers: { Authorization: `Bearer ${who.token}`, 'X-Tenant-Id': who.tid, 'Idempotency-Key': `key-${crypto.randomBytes(8).toString('hex')}` }, body: fd });
  return { status: res.status, json: (await res.json()) as { data?: any; code?: string } };
};
const finish = async (who: Who, id: string) => {
  const w = new m.ExtractionWorker(new m.LocalDiskStore(tmpDir, 'node-a'), 60_000);
  for (let i = 0; i < 50; i++) {
    await w.tick();
    const r = await api(who, 'GET', `/policy-extractions/${id}`);
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(r.json.data?.status)) return r.json.data;
  }
  throw new Error('job did not finish');
};
const pool = async (who: Who) => m.PolicyCredits.companyView((await m.Tenant.findById(who.tenantId).lean())!);
const agentCredits = async (who: Who) => m.PolicyCredits.agentView((await m.Membership.findById(who.membershipId).lean())!);
/** Spends one credit the way an upload does (inside a transaction), true when it was taken. */
const spend = (who: Who, kind: 'company' | 'agent') =>
  m
    .withTransaction((s) => m.PolicyCredits.consume(who.tenantId, kind === 'agent' ? { kind: 'agent', membershipId: who.membershipId } : { kind: 'company' }, s))
    .then(() => true, (e: { code?: string }) => e.code ?? 'ERROR');

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mock = new MockOpenAI();
  const mockUrl = await mock.start();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-credit-test-'));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_credit_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    AI_EXTRACTION_ENABLED: 'true',
    OPENAI_API_KEY: 'sk-test-mock-key-not-a-real-key-000000',
    OPENAI_BASE_URL: mockUrl,
    OPENAI_REQUEST_TIMEOUT_MS: '1500',
    EXTRACTION_TMP_DIR: tmpDir,
    POLICY_DOCUMENTS_DIR: path.join(tmpDir, 'policy-documents'),
    EXTRACTION_NODE_ID: 'node-a',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RATE_LIMIT_MAX_REQUESTS: '100000',
  });
  m.createApp = (await import('../../src/app.js')).createApp;
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.AuthService = await import('../../src/modules/auth/auth.service.js');
  m.BillingService = await import('../../src/modules/platform/billing/billing.service.js');
  m.PolicyCredits = await import('../../src/modules/platform/extractions/policyCredits.service.js');
  m.withTransaction = (await import('../../src/core/db/transaction.js')).withTransaction;
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.Plan = (await import('../../src/modules/platform/plans/plan.model.js')).Plan;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.ExtractionWorker = (await import('../../src/jobs/extraction.worker.js')).ExtractionWorker;
  ({ LocalDiskStore: m.LocalDiskStore, setTempFileStore: m.setTempFileStore } = await import('../../src/modules/platform/extractions/storage/localDiskStore.js'));
  m.runAsPlatform = (await import('../../src/core/context/requestContext.js')).runAsPlatform;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  m.setTempFileStore(new m.LocalDiskStore(tmpDir, 'node-a'));
  server = m.createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  mock.next.length = 0;
  mock.detect = 'Motor';
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
  await mock.stop();
  await rs.stop({ doCleanup: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------

test('1. a 1,000-credit plan: credits granted on purchase, the 1,000th upload works, the 1,001st is refused', async () => {
  const owner = await company();
  await buyPlan(owner, 1000);
  const view = await pool(owner);
  assert.deepEqual([view.total, view.used, view.remaining, view.unallocated], [1000, 0, 1000, 1000]);
  const sub = await (await import('../../src/modules/platform/billing/subscription.model.js')).Subscription.findOne({ tenantId: owner.tenantId, status: 'active' }).lean();
  assert.equal(sub!.policyCredits, 1000, 'recorded on the subscription');
  assert.equal((await m.Tenant.findById(owner.tenantId).lean())!.limits.maxCustomers, null, 'plans no longer limit customers');

  await m.Tenant.updateOne({ _id: owner.tenantId }, { $set: { 'entitlements.aiCredits.used': 998 } });
  const res = await upload(owner);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal((await pool(owner)).used, 999);
  assert.equal(await spend(owner, 'company'), true, 'credit 1,000');
  assert.equal(await spend(owner, 'company'), 'AI_CREDITS_EXHAUSTED', 'credit 1,001');
  const refused = await upload(owner);
  assert.equal(refused.status, 403);
  assert.equal(refused.json.code, 'AI_CREDITS_EXHAUSTED');
  const after = await pool(owner);
  assert.deepEqual([after.used, after.remaining, after.low], [1000, 0, true]);
});

test('2-7. Gold (5,000): 500 + 2,000 to two agents; limits per agent; totals; over-allocation refused; lowering releases credits', async () => {
  const owner = await company();
  await buyPlan(owner, 5000);
  const a1 = await member(owner, 'agent', 'Agent One');
  const a2 = await member(owner, 'agent', 'Agent Two');

  // 2. Allocations.
  assert.equal((await allocate(owner, a1, 500)).status, 200);
  const r2 = await allocate(owner, a2, 2000);
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.deepEqual([r2.json.data.company.allocatedToAgents, r2.json.data.company.unallocated, r2.json.data.company.remaining], [2500, 2500, 5000]);
  const listed = await api(owner, 'GET', '/policy-credits');
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.json.data.agents.map((r: any) => [r.name.split(' ').slice(0, 2).join(' '), r.allocated, r.used, r.remaining]).sort(),
    [['Agent One', 500, 0, 500], ['Agent Two', 2000, 0, 2000]]
  );

  // 3 + 5. Agent 1 uses 100 (one real upload, 99 more spent the same way).
  const up = await upload(a1);
  assert.equal(up.status, 201, JSON.stringify(up.json));
  for (let i = 0; i < 99; i++) assert.equal(await spend(a1, 'agent'), true);
  assert.deepEqual(await agentCredits(a1), { allocated: 500, used: 100, remaining: 400, low: false });
  let view = await pool(owner);
  assert.deepEqual([view.used, view.remaining, view.usedByAgents, view.usedByCompany, view.unallocated], [100, 4900, 100, 0, 2500], 'company totals include the agent');

  // Agent 2 uses 500.
  await m.Membership.updateOne({ _id: a2.membershipId }, { $set: { 'policyCredits.used': 499 } });
  await m.Tenant.updateOne({ _id: owner.tenantId }, { $inc: { 'entitlements.aiCredits.used': 499, 'entitlements.aiCredits.agentUsed': 499 } });
  assert.equal(await spend(a2, 'agent'), true);
  assert.deepEqual((await agentCredits(a2)).remaining, 1500);
  view = await pool(owner);
  assert.deepEqual([view.used, view.remaining, view.unallocated], [600, 4400, 2500]);

  // 3. Agent 1 can never go past 500.
  await m.Membership.updateOne({ _id: a1.membershipId }, { $set: { 'policyCredits.used': 499 } });
  await m.Tenant.updateOne({ _id: owner.tenantId }, { $inc: { 'entitlements.aiCredits.used': 399, 'entitlements.aiCredits.agentUsed': 399 } });
  assert.equal(await spend(a1, 'agent'), true, 'credit 500');
  assert.equal(await spend(a1, 'agent'), 'AGENT_CREDITS_EXHAUSTED', 'credit 501');
  const blocked = await upload(a1);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.code, 'AGENT_CREDITS_EXHAUSTED');
  const mine = await api(a1, 'GET', '/policy-credits/me');
  assert.deepEqual([mine.json.data.scope, mine.json.data.remaining], ['agent', 0]);
  const agentUsedBefore = (await pool(owner)).usedByAgents;
  assert.equal(agentUsedBefore, 1000, 'agent 1 500 + agent 2 500');

  // 6. Never more than is free.
  const over = await allocate(owner, a1, 500 + 2501);
  assert.equal(over.status, 409);
  assert.equal(over.json.code, 'INSUFFICIENT_CREDITS');
  assert.equal((await allocate(owner, a1, 500 + 2500)).status, 200, 'exactly what is free is fine');
  assert.equal((await pool(owner)).unallocated, 0);
  // Company users can't touch credits reserved for agents.
  const staff = await member(owner, 'staff');
  assert.equal((await upload(staff)).json.code, 'CREDITS_ALLOCATED_TO_AGENTS');

  // 7. Lowering releases credits; never below what was used.
  const below = await allocate(owner, a2, 499);
  assert.equal(below.status, 409);
  assert.equal(below.json.code, 'ALLOCATION_BELOW_USED');
  const lowered = await allocate(owner, a2, 1000);
  assert.equal(lowered.status, 200);
  assert.equal(lowered.json.data.company.unallocated, 1000, '2,000 -> 1,000 gives 1,000 back');
  assert.equal(await spend(staff, 'company'), true, 'the company can use released credits');
  const totals = await pool(owner);
  assert.ok(totals.usedByCompany + totals.allocatedToAgents <= totals.total!, 'company use + allocations never exceed the plan');
});

test('8. a failed AI reading gives the credit back to the agent who paid (and to the company total)', async () => {
  const owner = await company();
  await buyPlan(owner, 100);
  const agent = await member(owner, 'agent');
  await allocate(owner, agent, 5);
  // Earlier tests left readings queued: finish them first, so they can't take the failing replies below.
  const w = new m.ExtractionWorker(new m.LocalDiskStore(tmpDir, 'node-a'), 60_000);
  const { ExtractionJob } = await import('../../src/modules/platform/extractions/extractionJob.model.js');
  for (let i = 0; i < 50 && (await ExtractionJob.exists({ status: { $in: ['QUEUED', 'PROCESSING'] } })); i++) await w.tick();
  mock.next.push({ kind: 'raw', content: 'this is not json' }, { kind: 'raw', content: 'still not json' }, { kind: 'raw', content: 'nope' });
  const res = await upload(agent);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal((await agentCredits(agent)).used, 1, 'charged while reading');
  const job = await finish(agent, res.json.data.id);
  assert.equal(job.status, 'FAILED');
  assert.deepEqual(job.credit, { charged: true, refunded: true, settled: false });
  assert.deepEqual(await agentCredits(agent), { allocated: 5, used: 0, remaining: 5, low: true });
  const view = await pool(owner);
  assert.deepEqual([view.used, view.usedByAgents, view.unallocated], [0, 0, 95]);
});

test('9. parallel uploads and allocations never overshoot the plan or an allocation', async () => {
  const owner = await company();
  await buyPlan(owner, 20);
  const agent = await member(owner, 'agent');
  await allocate(owner, agent, 6);
  const agentRuns = await Promise.all(Array.from({ length: 15 }, () => spend(agent, 'agent')));
  assert.equal(agentRuns.filter((r) => r === true).length, 6, 'exactly the allocation');
  const companyRuns = await Promise.all(Array.from({ length: 30 }, () => spend(owner, 'company')));
  assert.equal(companyRuns.filter((r) => r === true).length, 14, 'exactly what no agent holds');
  const view = await pool(owner);
  assert.deepEqual([view.used, view.remaining], [20, 0]);

  // Parallel allocations: only what is free is given out.
  const owner2 = await company();
  await buyPlan(owner2, 100);
  const agents = await Promise.all(Array.from({ length: 5 }, () => member(owner2, 'agent')));
  const results = await Promise.all(agents.map((a) => allocate(owner2, a, 30)));
  assert.equal(results.filter((r) => r.status === 200).length, 3, '3 x 30 fit in 100, a 4th would not');
  assert.ok(results.every((r) => [200, 409].includes(r.status)), JSON.stringify(results.map((r) => r.json.code)));
  const v2 = await pool(owner2);
  assert.equal(v2.allocatedToAgents, 90);
  const sum = (await m.Membership.find({ tenantId: owner2.tenantId, role: 'agent' }).lean()).reduce((n, x) => n + (x.policyCredits?.allocated ?? 0), 0);
  assert.equal(sum, 90, 'the pool counter matches the agents');
});

test('10-11. agents cannot change or view allocations; another company cannot touch them', async () => {
  const owner = await company();
  await buyPlan(owner, 50);
  const agent = await member(owner, 'agent');
  await allocate(owner, agent, 10);
  const self = await allocate(agent, agent, 50);
  assert.equal(self.status, 403, 'an agent cannot raise their own allocation');
  assert.equal((await api(agent, 'GET', '/policy-credits')).status, 403);
  assert.equal((await agentCredits(agent)).allocated, 10);
  const staff = await member(owner, 'staff');
  assert.equal((await allocate(staff, agent, 20)).status, 403, 'staff (no agents.manage) cannot either');

  const other = await company();
  await buyPlan(other, 50);
  const foreign = await allocate(other, agent, 20);
  assert.equal(foreign.status, 404, 'an agent of another company is not found');
  assert.equal((await agentCredits(agent)).allocated, 10);
  const otherList = await api(other, 'GET', '/policy-credits');
  assert.equal(otherList.json.data.agents.length, 0, 'lists only its own agents');
});

test('a new plan period resets usage; allocations that no longer fit are cleared', async () => {
  const owner = await company();
  await buyPlan(owner, 100);
  const agent = await member(owner, 'agent');
  await allocate(owner, agent, 40);
  await spend(agent, 'agent');
  await spend(owner, 'company');
  await buyPlan(owner, 100); // renewal
  assert.deepEqual(await agentCredits(agent), { allocated: 40, used: 0, remaining: 40, low: false });
  let view = await pool(owner);
  assert.deepEqual([view.total, view.used, view.allocatedToAgents, view.unallocated], [100, 0, 40, 60]);
  await buyPlan(owner, 30); // smaller plan: 40 no longer fits
  assert.equal((await agentCredits(agent)).allocated, 0);
  view = await pool(owner);
  assert.deepEqual([view.total, view.allocatedToAgents, view.unallocated], [30, 0, 30]);
  // A plan without a credit limit (older plans) stays unlimited, as before.
  await buyPlan(owner, null);
  view = await pool(owner);
  assert.deepEqual([view.total, view.remaining, view.unallocated], [null, null, null]);
  assert.equal(await spend(owner, 'company'), true);
});

test('an agent saves a policy from their own upload (assigned to them), never by hand', async () => {
  const owner = await company();
  await buyPlan(owner, 50);
  const agent = await member(owner, 'agent');
  await allocate(owner, agent, 3);
  const cfg = await api(agent, 'GET', '/policy-extractions/config');
  assert.deepEqual([cfg.json.data.credits.scope, cfg.json.data.credits.remaining], ['agent', 3]);

  mock.next.push({ kind: 'json', content: { detected_insurance_type: 'Health', customer_name: 'Agent Customer', insurance_company_name: 'Agent Health Co', plan_name: 'Basic', policy_number: 'AG-0001', policy_start_date: '2025-09-05', policy_end_date: '2026-09-04', sum_assured: 100000, total_premium: 5000, payment_mode: 'Yearly' } });
  const res = await upload(agent);
  const job = await finish(agent, res.json.data.id);
  assert.equal(job.status, 'COMPLETED', JSON.stringify(job.error));
  const full = (await api(agent, 'GET', `/policy-extractions/${job.id}`)).json.data;
  const customer = (await api(agent, 'POST', '/customers', { name: 'Agent Customer', phone: '9876500001' })).json.data;
  const p = full.form.prefill;
  const body = { policyNumber: p.policyNumber, customerId: customer._id, type: p.type, insurer: p.insurer || 'Agent Health Co', ...(p.newInsuranceCompany ? { newInsuranceCompany: p.newInsuranceCompany } : {}), sumInsuredPaise: 10_000_000, premiumPaise: 500_000, premiumFrequency: 'Yearly', startDate: p.startDate, endDate: p.endDate, details: p.details, extractionJobId: job.id };
  const saved = await api(agent, 'POST', '/policies', body);
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const agentId = (await m.Membership.findById(agent.membershipId).lean())!;
  assert.equal(String(saved.json.data.agentId), String(agentId.agentRef ?? agentId.userId), 'assigned to the agent who uploaded it');
  assert.equal((await api(agent, 'GET', `/policies/${saved.json.data._id}`)).status, 200, 'the agent sees it');
  const byHand = await api(agent, 'POST', '/policies', { ...body, policyNumber: 'AG-0002', extractionJobId: undefined });
  assert.equal(byHand.json.code, 'AGENT_UPLOAD_ONLY');
  assert.equal((await agentCredits(agent)).used, 1, 'one upload, one credit; saving costs nothing');
});

test('a plan given credits later: applied to the clients already on it, keeping what they used', async () => {
  const owner = await company();
  const plan = await buyPlan(owner, null); // an older plan without credits
  assert.equal((await pool(owner)).total, null, 'unlimited before');
  await spend(owner, 'company');
  const agent = await member(owner, 'agent');
  await allocate(owner, agent, 30);
  await m.Plan.updateOne({ _id: plan._id }, { $set: { 'limits.policyCredits': 100 } });
  const preview = await m.runAsPlatform(() => m.BillingService.applyPlanCredits(plan._id, { apply: false }));
  assert.deepEqual(preview.clients.map((c) => [c.before, c.after]), [[null, 100]]);
  assert.equal((await pool(owner)).total, null, 'a preview changes nothing');
  await m.runAsPlatform(() => m.BillingService.applyPlanCredits(plan._id, { apply: true }));
  const view = await pool(owner);
  assert.deepEqual([view.total, view.used, view.allocatedToAgents, view.unallocated], [100, 1, 30, 69]);
  assert.equal((await agentCredits(agent)).allocated, 30, 'allocations that fit are kept');
});
