/**
 * Zero-touch save from a policy PDF (autoSetup.service.ts, POST /policy-extractions/:id/save):
 * the customer found or created from the PDF (PAN first), the policy, the family tree and the agent,
 * in one request. Real Express app, in-memory MongoDB replica set, the local mock OpenAI and the
 * real extraction worker.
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
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  ExtractionWorker: typeof import('../../src/jobs/extraction.worker.js').ExtractionWorker;
  LocalDiskStore: typeof import('../../src/modules/platform/extractions/storage/localDiskStore.js').LocalDiskStore;
  setTempFileStore: typeof import('../../src/modules/platform/extractions/storage/localDiskStore.js').setTempFileStore;
  runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;
};

type Who = { token: string; tid: string; tenantId: Types.ObjectId; membershipId: Types.ObjectId };

const signIn = async (email: string) => ((await m.AuthService.login({ email, password: 'password123' }, {})).result as { tokens: { accessToken: string } }).tokens.accessToken;
const company = async (): Promise<Who> => {
  const email = `auto${++seq}@example.com`;
  const { tenant, owner } = await m.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: `Auto Co ${seq}`, owner: { name: 'Auto Owner', email, password: 'password123' }, enforceSingleTrial: false }));
  const ms = (await m.Membership.findOne({ tenantId: tenant._id, userId: owner._id }).lean())!;
  return { token: await signIn(email), tid: tenant._id.toString(), tenantId: tenant._id, membershipId: ms._id };
};
const agentOf = async (of: Who): Promise<Who> => {
  const email = `autoagent${++seq}@example.com`;
  const user = await m.User.create({ name: `Agent ${seq}`, email, password: 'password123' });
  const ms = await m.Membership.create({ userId: user._id, tenantId: of.tenantId, role: 'agent', status: 'active', joinedAt: new Date(), policyCredits: { allocated: 10, used: 0 } });
  return { ...of, token: await signIn(email), membershipId: ms._id };
};

const api = async (who: Who, method: string, p: string, body?: unknown) => {
  const res = await fetch(`${base}/api/v1/app${p}`, { method, headers: { Authorization: `Bearer ${who.token}`, 'X-Tenant-Id': who.tid, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: (await res.json()) as { data?: any; code?: string; message?: string; errors?: any } };
};

/** Reads a PDF whose AI reply is `reply`; returns the completed job with its form. */
const read = async (who: Who, reply: Record<string, unknown>) => {
  mock.next.push({ kind: 'json', content: reply });
  const fd = new FormData();
  fd.append('file', new Blob([await textPdf(2)], { type: 'application/pdf' }), 'policy.pdf');
  const up = await fetch(`${base}/api/v1/app/policy-extractions`, { method: 'POST', headers: { Authorization: `Bearer ${who.token}`, 'X-Tenant-Id': who.tid, 'Idempotency-Key': `key-${crypto.randomBytes(8).toString('hex')}` }, body: fd });
  const id = ((await up.json()) as { data: { id: string } }).data.id;
  const w = new m.ExtractionWorker(new m.LocalDiskStore(tmpDir, 'node-a'), 60_000);
  for (let i = 0; i < 50; i++) {
    await w.tick();
    const r = await api(who, 'GET', `/policy-extractions/${id}`);
    if (r.json.data?.status === 'COMPLETED') return r.json.data;
    if (['FAILED', 'CANCELLED'].includes(r.json.data?.status)) throw new Error(JSON.stringify(r.json.data.error));
  }
  throw new Error('job did not finish');
};
/** The policy body the upload page sends (from the prefilled form). */
const policyOf = (job: any, over: Record<string, unknown> = {}) => {
  const p = job.form.prefill;
  return {
    policyNumber: p.policyNumber,
    type: p.type,
    insurer: p.insurer,
    ...(p.insuranceCompanyId ? { insuranceCompanyId: p.insuranceCompanyId } : { newInsuranceCompany: p.newInsuranceCompany || p.insurer }),
    sumInsuredPaise: Math.round((p.sumInsured || 1) * 100),
    premiumPaise: Math.round((p.premium || 1) * 100),
    premiumFrequency: p.premiumFrequency || 'Yearly',
    startDate: p.startDate,
    endDate: p.endDate,
    insuredPersons: (p.insuredPersons ?? []).map((x: any) => ({ name: x.name, gender: x.gender || null, dateOfBirth: x.dateOfBirth || null, age: x.age === '' ? null : x.age, relationship: x.relationship || null })),
    details: p.details,
    ...over,
  };
};
const save = (who: Who, job: any, body: Record<string, unknown> = {}) => api(who, 'POST', `/policy-extractions/${job.id}/save`, { policy: policyOf(job), ...body });

const KAPADIA = (over: Record<string, unknown> = {}) => ({
  detected_insurance_type: 'Health',
  customer_name: 'MR. RAJESH KAPADIA',
  customer_mobile: '9876543210',
  customer_email: 'rajesh.kapadia@example.com',
  customer_address: '12, Shanti Nagar, Navrangpura, Ahmedabad, Gujarat - 380009',
  customer_pan: 'ABCPK1234D',
  policyholder_date_of_birth: '1980-04-12',
  policyholder_gender: 'Male',
  insurance_company_name: 'Care Health Insurance Limited',
  plan_name: 'Care Supreme',
  policy_number: `CARE-${++seq}`,
  policy_start_date: '2025-09-05',
  policy_end_date: '2026-09-04',
  sum_assured: 1000000,
  total_premium: 35116,
  payment_mode: 'Yearly',
  health_cover_type: 'Floater',
  insured_persons: [
    { name: 'Rajesh Kapadia', gender: 'Male', date_of_birth: '1980-04-12', age: 45, relationship: 'Self' },
    { name: 'Meena Kapadia', gender: 'Female', date_of_birth: '1983-07-01', age: 42, relationship: 'Spouse' },
    { name: 'Aarav Kapadia', gender: 'Male', date_of_birth: '2012-02-20', age: 13, relationship: 'Son' },
  ],
  nominee_name: 'Meena Kapadia',
  nominee_relationship: 'Wife',
  ...over,
});

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mock = new MockOpenAI();
  const mockUrl = await mock.start();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-auto-test-'));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_auto_test'),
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
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
  await mock.stop();
  await rs.stop({ doCleanup: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------

test('first PDF: customer created from the PDF (name, mobile, PAN, address + pincode, DOB), family tree built, policy linked', async () => {
  const owner = await company();
  const job = await read(owner, KAPADIA());
  assert.equal(job.form.prefill.customerPan, 'ABCPK1234D', 'PAN read into the form');
  const res = await save(owner, job);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const { policy, setup } = res.json.data;
  assert.equal(setup.customer.action, 'created');
  const customer = (await api(owner, 'GET', `/customers/${setup.customer.id}`)).json.data;
  const c = customer.customer ?? customer;
  assert.equal(c.name, 'Rajesh Kapadia', 'title dropped, capitalised');
  assert.equal(c.pan, 'ABCPK1234D');
  assert.equal(c.phone, '9876543210');
  assert.equal(c.email, 'rajesh.kapadia@example.com');
  assert.equal(c.address.zipCode, '380009');
  assert.equal(c.gender, 'Male');
  assert.equal(setup.family.action, 'created');
  assert.equal(setup.family.name, 'Kapadia Family');
  const family = (await api(owner, 'GET', `/family-groups/${setup.family.id}`)).json.data;
  assert.deepEqual(family.members.map((x: any) => [x.name, x.relationship]).sort(), [['Aarav Kapadia', 'Son'], ['Meena Kapadia', 'Spouse'], ['Rajesh Kapadia', 'Self']].sort());
  assert.equal(String(family.members.find((x: any) => x.relationship === 'Self').customerId), setup.customer.id, 'Self is the customer');
  assert.equal(String(policy.familyGroupId), setup.family.id, 'policy linked to the family');
  assert.deepEqual(family.policies.map((p: any) => p._id), [policy._id]);
});

test('second PDF of the same person (PAN): no new customer, joins the same family, only new people added; a retry never duplicates', async () => {
  const owner = await company();
  const first = (await save(owner, await read(owner, KAPADIA()))).json.data.setup;
  // Masked mobile, different email: the PAN decides.
  const job = await read(owner, KAPADIA({ customer_mobile: 'XXXXXX3210', customer_email: 'other@example.com', insured_persons: [
    { name: 'Rajesh Kapadia', relationship: 'Self' },
    { name: 'Meena Kapadia', relationship: 'Spouse' },
    { name: 'Diya Kapadia', gender: 'Female', relationship: 'Daughter' },
  ] }));
  const res = await save(owner, job);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const { setup } = res.json.data;
  assert.deepEqual([setup.customer.action, setup.customer.matchedBy, setup.customer.id], ['matched', 'PAN', first.customer.id]);
  assert.deepEqual([setup.family.action, setup.family.id, setup.family.membersAdded], ['joined', first.family.id, ['Diya Kapadia']]);
  const family = (await api(owner, 'GET', `/family-groups/${first.family.id}`)).json.data;
  assert.equal(family.members.length, 4, 'Self, Spouse, Son, Daughter: nobody twice');
  assert.equal(family.policies.length, 2);
  assert.equal((await api(owner, 'GET', '/customers?limit=50')).json.meta?.total, 1, 'still one customer');
  const again = await save(owner, job);
  assert.equal(again.status, 200);
  assert.equal(again.json.data.alreadySaved, true);
  assert.equal(again.json.data.policy._id, res.json.data.policy._id, 'a retry returns the same policy');
});

test('an existing customer gets only what is missing; a masked mobile on file is completed by a full one', async () => {
  const owner = await company();
  const made = (await api(owner, 'POST', '/customers', { name: 'Rajesh Kapadia', phone: 'XXXXXX3210', email: 'rajesh.kapadia@example.com' })).json.data;
  const res = await save(owner, await read(owner, KAPADIA()));
  const { setup } = res.json.data;
  assert.deepEqual([setup.customer.action, setup.customer.id], ['matched', made._id]);
  assert.deepEqual(setup.customer.filled.sort(), ['PAN', 'address', 'date of birth', 'gender', 'mobile'].sort());
  const c = (await api(owner, 'GET', `/customers/${made._id}`)).json.data;
  const cust = c.customer ?? c;
  assert.deepEqual([cust.phone, cust.pan, cust.email], ['9876543210', 'ABCPK1234D', 'rajesh.kapadia@example.com']);
});

test('a PDF without the policyholder mobile needs review; a failed policy leaves no customer behind', async () => {
  const owner = await company();
  const noMobile = await save(owner, await read(owner, KAPADIA({ customer_mobile: null, customer_pan: 'ABCPK9999Z' })));
  assert.equal(noMobile.status, 422);
  assert.equal(noMobile.json.code, 'NEEDS_REVIEW');
  const ok = await save(owner, await read(owner, KAPADIA({ policy_number: 'DUP-1', customer_pan: 'ABCPK1111A' })));
  assert.equal(ok.status, 201);
  // Same policy number, a different person: the policy is refused, and the new customer removed again.
  const dup = await read(owner, KAPADIA({ policy_number: 'DUP-1', customer_name: 'Suresh Patel', customer_mobile: '9123456780', customer_email: 'suresh@example.com', customer_pan: 'BBBPP2222B', insured_persons: [] }));
  const refused = await save(owner, dup);
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  const list = (await api(owner, 'GET', '/customers?limit=50&search=Suresh')).json;
  assert.equal(list.meta?.total, 0, 'no orphan customer');
});

test('parallel saves of one household create one customer and one family', async () => {
  const owner = await company();
  const jobs = [await read(owner, KAPADIA()), await read(owner, KAPADIA()), await read(owner, KAPADIA())];
  const results = await Promise.all(jobs.map((j) => save(owner, j)));
  assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.json.message)));
  assert.equal(new Set(results.map((r) => r.json.data.setup.customer.id)).size, 1, 'one customer');
  assert.equal(new Set(results.map((r) => r.json.data.setup.family.id)).size, 1, 'one family');
  const fam = (await api(owner, 'GET', `/family-groups/${results[0].json.data.setup.family.id}`)).json.data;
  assert.equal(fam.members.length, 3);
  assert.equal(fam.policies.length, 3);
});

test('an agent upload: their own customer and family, the policy assigned to them; a company customer they cannot see is never used', async () => {
  const owner = await company();
  const companyCustomer = (await save(owner, await read(owner, KAPADIA()))).json.data.setup.customer.id;
  const agent = await agentOf(owner);
  const res = await save(agent, await read(agent, KAPADIA()));
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const { policy, setup } = res.json.data;
  assert.equal(setup.customer.action, 'created');
  assert.notEqual(setup.customer.id, companyCustomer, 'never the company customer the agent cannot see');
  assert.equal(setup.family.action, 'created');
  const ms = (await m.Membership.findById(agent.membershipId).lean())!;
  assert.equal(String(policy.agentId), String(ms.agentRef ?? ms.userId), 'assigned to the uploading agent');
  assert.equal((await api(agent, 'GET', `/family-groups/${setup.family.id}`)).status, 200, 'the agent sees their family');
  assert.equal((await api(agent, 'GET', `/customers/${setup.customer.id}`)).status, 200, 'and their customer');
});

test('reports hub: every report opens with KPIs and rows and exports as CSV; agents see only their own reports', async () => {
  const owner = await company();
  await save(owner, await read(owner, KAPADIA()));
  await save(owner, await read(owner, KAPADIA({ customer_name: 'Suresh Patel', customer_mobile: '9123456780', customer_email: 'suresh@example.com', customer_pan: 'BBBPP2222B', insured_persons: [] })));
  const hub = await api(owner, 'GET', '/reports');
  assert.equal(hub.status, 200);
  const keys = hub.json.data.map((r: any) => r.key);
  assert.deepEqual(keys, ['policy-register', 'expected-commission', 'client-portfolio', 'renewals', 'team-performance', 'ai-ledger']);
  assert.equal(hub.json.data.find((r: any) => r.key === 'policy-register').count, 2);
  for (const key of keys) {
    const r = await api(owner, 'GET', `/reports/${key}?limit=5`);
    assert.equal(r.status, 200, `${key}: ${JSON.stringify(r.json)}`);
    assert.ok(r.json.data.kpis.length >= 3 && Array.isArray(r.json.data.rows) && r.json.data.columns.length > 3, key);
    const csv = await fetch(`${base}/api/v1/app/reports/${key}/export`, { headers: { Authorization: `Bearer ${owner.token}`, 'X-Tenant-Id': owner.tid } });
    assert.equal(csv.status, 200, key);
    assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
    assert.equal((await csv.text()).trim().split('\r\n').length, 1 + r.json.data.total, `${key}: header + every row`);
  }
  const register = (await api(owner, 'GET', '/reports/policy-register')).json.data;
  assert.equal(register.rows.length, 2);
  assert.ok(register.rows.every((x: any) => x.insurer && x.totalPremium > 0 && x.renewalDate));
  const portfolio = (await api(owner, 'GET', '/reports/client-portfolio')).json.data;
  assert.deepEqual(portfolio.rows.map((x: any) => x.rank), [1, 2]);
  const ledger = (await api(owner, 'GET', '/reports/ai-ledger')).json.data;
  assert.equal(ledger.kpis[0].value, 2, 'two PDFs read');
  assert.equal((await api(owner, 'GET', '/reports/policy-register?search=Suresh')).json.data.total, 1, 'search');

  const agent = await agentOf(owner);
  const agentHub = (await api(agent, 'GET', '/reports')).json.data.map((r: any) => r.key);
  assert.ok(!agentHub.includes('team-performance') && !agentHub.includes('ai-ledger'), JSON.stringify(agentHub));
  assert.equal((await api(agent, 'GET', '/reports/ai-ledger')).status, 404);
  assert.equal((await api(agent, 'GET', '/reports/policy-register')).json.data.total, 0, 'an agent sees only their own policies');
});
