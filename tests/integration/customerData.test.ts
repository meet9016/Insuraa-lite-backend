/**
 * Insuraa Customer app — Phase 3 (read-only agency data), over real HTTP.
 *
 * Agency A: Priya (policyholder of P1 health, active, ends in 20 days, her son Aarav insured, assigned to
 * agent Kiran, PDF attached; P2 motor, Active but past its end date -> Expired; P3 Draft; P4 Cancelled)
 * and Ravi (P5, same family group, his own claim). Agency B: a policy of another customer.
 * Checks: owner-only data, effectiveStatus, staff-only fields never returned, family privacy, PDF
 * streaming headers, IDOR / cross-customer / cross-tenant refusals, strict queries, token scopes.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';

let rs: MongoMemoryReplSet;
let server: Server;
let base = '';
const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-custdata-'));
const DAY = 86_400_000;

const m = {} as {
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  outbox: typeof import('../../src/modules/platform/email/email.service.js').outbox;
  ctx: typeof import('../../src/core/context/requestContext.js');
  legacyModels: typeof import('../../src/core/db/tenantModels.js').legacyModels;
  getDocumentStore: typeof import('../../src/modules/tenant/policies/policyDocuments.js').getDocumentStore;
};

const call = async (method: string, p: string, opts: { token?: string; body?: unknown; staff?: boolean } = {}) => {
  const tid = opts.staff && opts.token ? JSON.parse(Buffer.from(opts.token.split('.')[1], 'base64url').toString()).tid : undefined;
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...(tid ? { 'X-Tenant-Id': tid } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await r.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    // binary
  }
  return { status: r.status, json, text, headers: r.headers };
};

const inTenant = <T>(tenantId: Types.ObjectId, fn: () => Promise<T>) => m.ctx.runWithContext({ tenantId, models: m.legacyModels(), permissions: [] }, fn);
const lastMail = (to: string, template: string) => [...m.outbox.messages].reverse().find((x) => x.to === to && x.template === template)!;
const PASSWORD = 'Secure#2026';

let seq = 0;
const agency = async (name: string) => {
  const email = `owner${++seq}@data.test`;
  const { tenant } = await m.ctx.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: name, owner: { name: `Owner ${seq}`, email, password: 'password123' }, enforceSingleTrial: false }));
  const login = await call('POST', '/v1/auth/login', { body: { email, password: 'password123' } });
  return { tenant, staffToken: login.json.data.tokens.accessToken as string, ownerId: new Types.ObjectId(login.json.data.user._id as string) };
};

/** Invitation -> OTP -> account; returns a link-bound access token. */
const activate = async (staffToken: string, customerId: Types.ObjectId, email: string, name: string) => {
  assert.equal((await call('POST', `/v1/app/customers/${customerId}/app-invitations`, { token: staffToken, staff: true, body: {} })).status, 201);
  const token = lastMail(email, 'customer_invitation').text.match(/app-invite\/([A-Za-z0-9_-]+)/)![1];
  await call('POST', '/v1/customer/auth/invitations/otp', { body: { token } });
  const otp = lastMail(email, 'customer_otp').text.match(/\b(\d{6})\b/)![1];
  const r = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp, password: PASSWORD, name } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { access: r.json.data.tokens.accessToken as string, refresh: r.json.data.tokens.refreshToken as string };
};

let A: Awaited<ReturnType<typeof agency>>;
let B: Awaited<ReturnType<typeof agency>>;
const ids = {} as Record<'priya' | 'ravi' | 'bCustomer' | 'p1' | 'p2' | 'p3' | 'p4' | 'p5' | 'pB' | 'claimPriya' | 'claimRavi' | 'group' | 'aarav' | 'raviMember' | 'priyaMember', Types.ObjectId>;
let docId = '';
let priya: { access: string; refresh: string };
let ravi: { access: string; refresh: string };

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_custdata_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RUN_JOBS: 'false',
    POLICY_DOCUMENTS_DIR: docsDir,
  });
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.outbox = (await import('../../src/modules/platform/email/email.service.js')).outbox;
  m.ctx = await import('../../src/core/context/requestContext.js');
  m.legacyModels = (await import('../../src/core/db/tenantModels.js')).legacyModels;
  m.getDocumentStore = (await import('../../src/modules/tenant/policies/policyDocuments.js')).getDocumentStore;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  const { createApp } = await import('../../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

  A = await agency('Agency Alpha Insurance');
  B = await agency('Agency Beta Brokers');
  const by = A.ownerId;
  const now = Date.now();
  const day = (n: number) => new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()) + n * DAY);

  // Agent Kiran of agency A, with a work phone.
  const kiran = await m.User.create({ name: 'Kiran Agent', email: 'kiran.login@data.test', password: 'password123', phone: '9000000001' });
  await m.Membership.create({ userId: kiran._id, tenantId: A.tenant._id, role: 'agent', status: 'active', joinedAt: new Date() });

  // A real PDF in the policy document store.
  const pdfPath = path.join(docsDir, 'source.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
  docId = await m.getDocumentStore().saveCopy(A.tenant._id.toString(), pdfPath);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(pdfPath)).digest('hex');

  await inTenant(A.tenant._id, async () => {
    const { Customer, Policy, Claim, FamilyGroup, StaffProfile } = m.legacyModels();
    await StaffProfile.create({ userId: kiran._id, workPhone: '9123456780', contactEmail: 'kiran@agency.test', createdBy: by, updatedBy: by });
    ids.priya = (await Customer.create({ name: 'Priya Shah', email: 'priya@data.test', phone: '9876543210', createdBy: by }))._id;
    ids.ravi = (await Customer.create({ name: 'Ravi Shah', email: 'ravi@data.test', phone: '9876543211', createdBy: by }))._id;
    const group = await FamilyGroup.create({
      name: 'Shah Family',
      nameKey: 'shah family',
      members: [
        { name: 'Priya Shah', relationship: 'Self', customerId: ids.priya, dateOfBirth: new Date('1990-04-12'), mobile: '9876543210', gender: 'Female' },
        { name: 'Aarav Shah', relationship: 'Son', dateOfBirth: new Date('2015-06-01'), gender: 'Male' },
        { name: 'Ravi Shah', relationship: 'Brother', customerId: ids.ravi, mobile: '9876543211', email: 'ravi@data.test', dateOfBirth: new Date('1988-01-01') },
      ],
      createdBy: by,
      updatedBy: by,
    });
    ids.group = group._id;
    ids.priyaMember = group.members[0]._id;
    ids.aarav = group.members[1]._id;
    ids.raviMember = group.members[2]._id;
    await FamilyGroup.updateOne({ _id: group._id }, { $set: { primaryMemberId: ids.priyaMember } });
    const base = { insurer: 'Star Health', createdBy: by, updatedBy: by, premiumFrequency: 'Yearly' as const };
    ids.p1 = (await Policy.create({ ...base, policyNumber: 'HLT-001', customerId: ids.priya, type: 'Health', sumInsuredPaise: 50_000_000, premiumPaise: 2_500_000, startDate: day(-345), endDate: day(20), status: 'Active',
      insuredPersons: [{ name: 'Priya Shah', relationship: 'Self' }, { name: 'aarav  SHAH', relationship: 'Son', age: 10 }], nominee: { name: 'Ravi Shah', relationship: 'Brother' },
      agentId: kiran._id, familyGroupId: group._id, commissionPercent: 15, referenceBy: 'Uncle Mehta', notes: 'INTERNAL NOTE', intermediary: { name: 'Broker X', code: 'BRK-9', phone: '111' },
      documents: [{ documentId: docId, fileName: 'Health policy 2026.pdf', sizeBytes: fs.statSync(pdfPath).size, sha256: sha, pages: 1, uploadedAt: new Date(), uploadedBy: by }],
      history: [{ at: new Date(), by, action: 'created' }] }))._id;
    ids.p2 = (await Policy.create({ ...base, insurer: 'ICICI Lombard', policyNumber: 'MOT-002', customerId: ids.priya, type: 'Motor', sumInsuredPaise: 80_000_000, premiumPaise: 1_200_000, startDate: day(-370), endDate: day(-5), status: 'Active', details: { vehicleNumber: 'GJ01AB1234', secretFlag: { nested: true } } }))._id;
    ids.p3 = (await Policy.create({ ...base, policyNumber: 'DRF-003', customerId: ids.priya, type: 'Life', sumInsuredPaise: 1, premiumPaise: 1, startDate: day(0), endDate: day(365), status: 'Draft' }))._id;
    ids.p4 = (await Policy.create({ ...base, policyNumber: 'LIF-004', customerId: ids.priya, type: 'Life', sumInsuredPaise: 100_000_000, premiumPaise: 3_000_000, startDate: day(-100), endDate: day(10), status: 'Cancelled' }))._id;
    ids.p5 = (await Policy.create({ ...base, policyNumber: 'RAV-005', customerId: ids.ravi, type: 'Health', sumInsuredPaise: 30_000_000, premiumPaise: 900_000, startDate: day(-10), endDate: day(355), status: 'Active', familyGroupId: group._id, insuredPersons: [{ name: 'Ravi Shah', relationship: 'Self' }] }))._id;
    ids.claimPriya = (await Claim.create({ claimNumber: 'CLM-20261101-ABC123', policyId: ids.p1, customerId: ids.priya, incidentDate: day(-12), reportedDate: day(-10), description: 'Hospitalisation for fever', claimedAmountPaise: 4_500_000, status: 'UnderReview', decisionNote: 'INTERNAL DECISION', createdBy: by, updatedBy: by,
      history: [{ at: new Date(now - 10 * DAY), by, action: 'created', to: 'Submitted' }, { at: new Date(now - 8 * DAY), by, action: 'updated' }, { at: new Date(now - 7 * DAY), by, action: 'status', from: 'Submitted', to: 'UnderReview' }] }))._id;
    ids.claimRavi = (await Claim.create({ claimNumber: 'CLM-20261101-DEF456', policyId: ids.p5, customerId: ids.ravi, incidentDate: day(-3), reportedDate: day(-2), description: 'Ravi claim', claimedAmountPaise: 100_000, createdBy: by, updatedBy: by }))._id;
  });
  await inTenant(B.tenant._id, async () => {
    const { Customer, Policy } = m.legacyModels();
    ids.bCustomer = (await Customer.create({ name: 'Other Person', email: 'other@data.test', phone: '9876500000', createdBy: B.ownerId }))._id;
    ids.pB = (await Policy.create({ policyNumber: 'B-001', customerId: ids.bCustomer, type: 'Health', insurer: 'X', sumInsuredPaise: 1, premiumPaise: 1, startDate: new Date(), endDate: new Date(now + 100 * DAY), status: 'Active', createdBy: B.ownerId, updatedBy: B.ownerId }))._id;
  });

  priya = await activate(A.staffToken, ids.priya, 'priya@data.test', 'Priya Shah');
  ravi = await activate(A.staffToken, ids.ravi, 'ravi@data.test', 'Ravi Shah');
});

after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
  fs.rmSync(docsDir, { recursive: true, force: true });
});

const FORBIDDEN_KEYS = ['commissionPercent', 'referenceBy', 'notes', 'history', 'intermediary', 'imdName', 'createdBy', 'updatedBy', 'agentId', 'decisionNote', 'tenantId', 'customerId', 'sha256', 'uploadedBy', 'mobile', 'phoneDigits'];
const FORBIDDEN_VALUES = ['INTERNAL NOTE', 'Uncle Mehta', 'BRK-9', 'INTERNAL DECISION', 'kiran.login@data.test'];
const assertClean = (json: unknown) => {
  const text = JSON.stringify(json);
  for (const k of FORBIDDEN_KEYS) assert.ok(!text.includes(`"${k}"`), `staff-only field "${k}" returned: ${text.slice(0, 300)}`);
  for (const v of FORBIDDEN_VALUES) assert.ok(!text.includes(v), `staff-only value "${v}" returned`);
};

test('dashboard: only the customer’s own active policies, renewals, open claims and family size', async () => {
  const r = await call('GET', '/v1/customer/dashboard', { token: priya.access });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const d = r.json.data;
  assert.equal(d.agency.name, 'Agency Alpha Insurance');
  assert.deepEqual(d.counts, { activePolicies: 1, renewalsDue60d: 1, openClaims: 1, familyMembers: 3 });
  assert.equal(d.totalSumInsuredPaise, 50_000_000, 'expired, cancelled, draft and other customers’ policies are not counted');
  assert.deepEqual(d.upcomingRenewals.map((p: any) => p.policyNumber), ['HLT-001']);
  assert.deepEqual(d.recentClaims.map((c: any) => c.claimNumber), ['CLM-20261101-ABC123']);
  assertClean(d);
});

test('policies: own non-draft policies with effective status; filters; strict query', async () => {
  const r = await call('GET', '/v1/customer/policies', { token: priya.access });
  assert.equal(r.status, 200);
  const byNumber = Object.fromEntries(r.json.data.map((p: any) => [p.policyNumber, p.status]));
  assert.deepEqual(byNumber, { 'MOT-002': 'Expired', 'LIF-004': 'Cancelled', 'HLT-001': 'Active' });
  assert.equal(r.json.meta.total, 3);
  const p1 = r.json.data.find((p: any) => p.policyNumber === 'HLT-001');
  assert.equal(p1.daysToExpiry, 20);
  assert.match(p1.endDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(p1.documentsCount, 1);
  assertClean(r.json.data);
  assert.deepEqual((await call('GET', '/v1/customer/policies?status=Active', { token: priya.access })).json.data.map((p: any) => p.policyNumber), ['HLT-001']);
  assert.deepEqual((await call('GET', '/v1/customer/policies?status=Expired', { token: priya.access })).json.data.map((p: any) => p.policyNumber), ['MOT-002']);
  assert.deepEqual((await call('GET', '/v1/customer/policies?type=Motor', { token: priya.access })).json.data.map((p: any) => p.policyNumber), ['MOT-002']);
  assert.equal((await call('GET', '/v1/customer/policies?status=Draft', { token: priya.access })).status, 400);
  assert.equal((await call('GET', `/v1/customer/policies?customerId=${ids.ravi}`, { token: priya.access })).status, 400, 'no customerId parameter accepted');
  assert.equal((await call('GET', '/v1/customer/policies?limit=1&page=2', { token: priya.access })).json.data.length, 1);
});

test('policy detail: customer fields, agent contact; staff-only fields and nested details never returned', async () => {
  const r = await call('GET', `/v1/customer/policies/${ids.p1}`, { token: priya.access });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const p = r.json.data;
  assert.equal(p.status, 'Active');
  assert.deepEqual(p.agent, { name: 'Kiran Agent', phone: '9123456780', email: 'kiran@agency.test' });
  assert.deepEqual(p.nominee, { name: 'Ravi Shah', relationship: 'Brother' });
  assert.equal(p.insuredPersons.length, 2);
  assert.equal(p.documents[0].fileName, 'Health policy 2026.pdf');
  assertClean(p);
  const motor = await call('GET', `/v1/customer/policies/${ids.p2}`, { token: priya.access });
  assert.equal(motor.json.data.status, 'Expired', 'effectiveStatus(): Active past its end date');
  assert.deepEqual(motor.json.data.details, { vehicleNumber: 'GJ01AB1234' }, 'only plain values of type-specific details');
  assert.equal(motor.json.data.agent, null);
});

test('IDOR: another customer’s policy, a draft, another agency’s policy and malformed ids are refused', async () => {
  for (const id of [ids.p5, ids.p3, ids.pB, new Types.ObjectId()]) {
    const r = await call('GET', `/v1/customer/policies/${id}`, { token: priya.access });
    assert.equal(r.status, 404, `policy ${id}`);
  }
  assert.equal((await call('GET', '/v1/customer/policies/not-an-id', { token: priya.access })).status, 400);
  assert.equal((await call('GET', `/v1/customer/policies/${ids.p1}`, { token: ravi.access })).status, 404, 'Ravi (same family) cannot read Priya’s policy');
});

test('policy PDF: streamed with safe headers to the owner only', async () => {
  const r = await call('GET', `/v1/customer/policies/${ids.p1}/documents/${docId}/content?disposition=attachment`, { token: priya.access });
  assert.equal(r.status, 200);
  assert.ok(r.text.startsWith('%PDF-'));
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.headers.get('content-disposition') ?? '', /^attachment; filename="Health policy 2026\.pdf"/);
  assert.equal((await call('GET', `/v1/customer/policies/${ids.p1}/documents/${'0'.repeat(32)}/content`, { token: priya.access })).status, 404);
  assert.equal((await call('GET', `/v1/customer/policies/${ids.p1}/documents/${docId}/content`, { token: ravi.access })).status, 404);
  assert.equal((await call('GET', `/v1/customer/policies/${ids.p5}/documents/${docId}/content`, { token: ravi.access })).status, 404, 'a document id only opens through its own policy');
  assert.equal((await call('GET', `/v1/customer/policies/${ids.p1}/documents/../../x/content`, { token: priya.access })).status, 404);
  assert.equal((await call('GET', `/v1/customer/policies/${ids.p1}/documents/${docId}/content`, { token: A.staffToken })).status, 403, 'staff tokens are refused');
});

test('renewals: overdue and due policies with buckets, cancelled excluded', async () => {
  const r = await call('GET', '/v1/customer/renewals', { token: priya.access });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.data.map((p: any) => [p.policyNumber, p.bucket, p.status]), [['MOT-002', 'overdue', 'Expired'], ['HLT-001', 'due_30', 'Active']]);
});

test('claims: own claims only, read-only timeline, no decision note or staff identities', async () => {
  const list = await call('GET', '/v1/customer/claims', { token: priya.access });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.data.map((c: any) => c.claimNumber), ['CLM-20261101-ABC123']);
  assert.equal(list.json.data[0].policy.policyNumber, 'HLT-001');
  assert.equal(list.json.data[0].open, true);
  const detail = await call('GET', `/v1/customer/claims/${ids.claimPriya}`, { token: priya.access });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.json.data.timeline.map((t: any) => t.status), ['Submitted', 'UnderReview']);
  assert.equal(detail.json.data.description, 'Hospitalisation for fever');
  assertClean(detail.json.data);
  assert.equal((await call('GET', `/v1/customer/claims/${ids.claimRavi}`, { token: priya.access })).status, 404);
  assert.deepEqual((await call('GET', '/v1/customer/claims?open=false', { token: priya.access })).json.data, []);
  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const r = await call(method, `/v1/customer/claims/${ids.claimPriya}`, { token: priya.access, body: { status: 'Approved' } });
    assert.equal(r.status, 404, `${method} must not exist`);
  }
});

test('family: members’ names and relationships only; coverage only from the customer’s OWN policies', async () => {
  const r = await call('GET', '/v1/customer/family', { token: priya.access });
  assert.equal(r.status, 200);
  const [g] = r.json.data;
  assert.equal(g.name, 'Shah Family');
  assert.equal(g.myPoliciesCount, 1, 'Ravi’s policy in the same family is not counted');
  assert.deepEqual(g.members.map((x: any) => [x.name, x.relationship, x.isMe, x.isPrimary]), [['Priya Shah', 'Self', true, true], ['Aarav Shah', 'Son', false, false], ['Ravi Shah', 'Brother', false, false]]);
  for (const k of ['dateOfBirth', 'email', 'mobile', 'gender', 'customerId']) assert.ok(!JSON.stringify(g).includes(`"${k}"`), k);

  const aarav = await call('GET', `/v1/customer/family/members/${ids.aarav}`, { token: priya.access });
  assert.equal(aarav.status, 200);
  assert.deepEqual(aarav.json.data.coveredBy.map((p: any) => p.policyNumber), ['HLT-001'], 'insured on Priya’s policy (name match ignores case/spacing)');
  assert.equal(aarav.json.data.dateOfBirth, null);
  const raviAsMember = await call('GET', `/v1/customer/family/members/${ids.raviMember}`, { token: priya.access });
  assert.deepEqual(raviAsMember.json.data.coveredBy, [], 'family membership never reveals another member’s own policies');
  assert.equal(raviAsMember.json.data.dateOfBirth, null);
  const me = await call('GET', `/v1/customer/family/members/${ids.priyaMember}`, { token: priya.access });
  assert.equal(me.json.data.dateOfBirth, '1990-04-12');
  assert.equal(me.json.data.coveredBy.length, 3);
  assert.equal((await call('GET', `/v1/customer/family/members/${new Types.ObjectId()}`, { token: priya.access })).status, 404);
});

test('agency: name and the agents on the customer’s policies (contact details, not login email)', async () => {
  const r = await call('GET', '/v1/customer/agency', { token: priya.access });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.name, 'Agency Alpha Insurance');
  assert.deepEqual(r.json.data.agents, [{ name: 'Kiran Agent', phone: '9123456780', email: 'kiran@agency.test', policiesCount: 1 }]);
  assertClean(r.json.data);
  assert.deepEqual((await call('GET', '/v1/customer/agency', { token: ravi.access })).json.data.agents, [], 'Ravi’s policy has no agent');
});

test('account-level tokens, staff tokens and suspended agencies are refused on every Phase 3 route', async () => {
  const accountLevel = (await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: priya.refresh } })).json.data.tokens.accessToken;
  const routes = ['/dashboard', '/agency', '/policies', `/policies/${ids.p1}`, '/renewals', '/claims', `/claims/${ids.claimPriya}`, '/family', `/family/members/${ids.aarav}`];
  for (const route of routes) {
    assert.equal((await call('GET', `/v1/customer${route}`, { token: accountLevel })).json.code, 'LINK_REQUIRED', route);
    assert.equal((await call('GET', `/v1/customer${route}`, { token: A.staffToken })).status, 403, route);
    assert.equal((await call('GET', `/v1/customer${route}`)).status, 401, route);
  }
  await m.Tenant.updateOne({ _id: A.tenant._id }, { $set: { 'lifecycle.state': 'SUSPENDED' } });
  try {
    for (const route of routes) assert.equal((await call('GET', `/v1/customer${route}`, { token: ravi.access })).json.code, 'AGENCY_UNAVAILABLE', route);
  } finally {
    await m.Tenant.updateOne({ _id: A.tenant._id }, { $set: { 'lifecycle.state': 'ACTIVE_TRIAL' } });
  }
});

test('staff App Access panel API: an agent manages only their own customers; resend replaces the invitation', async () => {
  // Neha: a customer of agent Kiran (policy assigned to him), not yet on the app.
  const kiran = (await m.User.findOne({ email: 'kiran.login@data.test' }).lean())!;
  const neha = await inTenant(A.tenant._id, async () => {
    const { Customer, Policy } = m.legacyModels();
    const c = await Customer.create({ name: 'Neha Patel', email: 'neha@data.test', phone: '9876543299', createdBy: A.ownerId });
    await Policy.create({ policyNumber: 'NEH-001', customerId: c._id, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 1, premiumPaise: 1, startDate: new Date(), endDate: new Date(Date.now() + 100 * DAY), status: 'Active', agentId: kiran._id, createdBy: A.ownerId, updatedBy: A.ownerId });
    return c._id;
  });
  const agentLogin = await call('POST', '/v1/auth/login', { body: { email: 'kiran.login@data.test', password: 'password123' } });
  const agent = agentLogin.json.data.tokens.accessToken as string;

  const status = await call('GET', `/v1/app/customers/${neha}/app-access`, { token: agent, staff: true });
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.data.canInvite, true);
  assert.equal(status.json.data.destinationHint, 'n***@d***.test');

  const customersBefore = await inTenant(A.tenant._id, async () => await m.legacyModels().Customer.countDocuments({}));
  assert.equal((await call('POST', `/v1/app/customers/${neha}/app-invitations`, { token: agent, staff: true, body: { language: 'hi' } })).status, 201);
  const first = lastMail('neha@data.test', 'customer_invitation').text.match(/app-invite\/([A-Za-z0-9_-]+)/)![1];
  const resend = await call('POST', `/v1/app/customers/${neha}/app-invitations`, { token: agent, staff: true, body: { language: 'gu' } });
  assert.equal(resend.status, 201);
  const second = lastMail('neha@data.test', 'customer_invitation').text.match(/app-invite\/([A-Za-z0-9_-]+)/)![1];
  assert.notEqual(first, second);
  assert.equal((await call('POST', '/v1/customer/auth/invitations/preview', { body: { token: first } })).status, 410, 'the replaced invitation stops working');
  assert.equal((await call('POST', '/v1/customer/auth/invitations/preview', { body: { token: second } })).json.data.language, 'gu');
  assert.equal(await inTenant(A.tenant._id, async () => await m.legacyModels().Customer.countDocuments({})), customersBefore, 'inviting never creates a customer record');

  const history = (await call('GET', `/v1/app/customers/${neha}/app-access`, { token: agent, staff: true })).json.data.invitations;
  assert.deepEqual(history.map((i: any) => i.status), ['PENDING', 'REVOKED']);
  const revoke = await call('POST', `/v1/app/customers/${neha}/app-invitations/${history[0].id}/revoke`, { token: agent, staff: true });
  assert.equal(revoke.status, 200);
  assert.equal((await call('POST', '/v1/customer/auth/invitations/preview', { body: { token: second } })).status, 410);

  // Ravi's record is not visible to Kiran: every app-access action answers "not found".
  assert.equal((await call('GET', `/v1/app/customers/${ids.ravi}/app-access`, { token: agent, staff: true })).status, 404);
  assert.equal((await call('POST', `/v1/app/customers/${ids.ravi}/app-invitations`, { token: agent, staff: true, body: {} })).status, 404);
  assert.equal((await call('POST', `/v1/app/customers/${ids.ravi}/app-access/revoke`, { token: agent, staff: true, body: {} })).status, 404);
  // Unknown channel / language values are refused.
  assert.equal((await call('POST', `/v1/app/customers/${neha}/app-invitations`, { token: agent, staff: true, body: { language: 'fr' } })).status, 400);
  assert.equal((await call('POST', `/v1/app/customers/${neha}/app-invitations`, { token: agent, staff: true, body: { channel: 'sms' } })).status, 400);
});
