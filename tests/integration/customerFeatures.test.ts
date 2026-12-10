/**
 * Insuraa Customer app — Phases 4-7 over real HTTP: document vault, sharing and agent document
 * requests, customer requests (profile / family), notifications (+ push outbox), claim assistance.
 * Security: owner-only access, no automatic staff access, pending requests grant nothing, version
 * pinning, revocation and expiry, content-based file validation, path containment, malware-scan
 * blocking, cross-customer / cross-agency refusals, append-only activity.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { PDFDocument } from 'pdf-lib';

let rs: MongoMemoryReplSet;
let server: Server;
let base = '';
const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-vault-'));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-vault-tmp-'));
const DAY = 86_400_000;

const m = {} as {
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  outbox: typeof import('../../src/modules/platform/email/email.service.js').outbox;
  pushOutbox: typeof import('../../src/modules/platform/customerAccounts/customerPush.js').pushOutbox;
  ctx: typeof import('../../src/core/context/requestContext.js');
  legacyModels: typeof import('../../src/core/db/tenantModels.js').legacyModels;
  storage: typeof import('../../src/modules/tenant/vault/vault.storage.js');
  job: typeof import('../../src/jobs/customerVault.job.js');
  env: typeof import('../../src/config/env.js').env;
};

type Res = { status: number; json: any; text: string; headers: Headers };
const call = async (method: string, p: string, opts: { token?: string; body?: unknown; staff?: boolean; form?: FormData } = {}): Promise<Res> => {
  const tid = opts.staff && opts.token ? JSON.parse(Buffer.from(opts.token.split('.')[1], 'base64url').toString()).tid : undefined;
  const r = await fetch(base + p, {
    method,
    headers: { ...(opts.form ? {} : { 'Content-Type': 'application/json' }), ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...(tid ? { 'X-Tenant-Id': tid } : {}) },
    body: opts.form ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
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
const form = (fields: Record<string, string>, file?: { name: string; bytes: Uint8Array; type?: string }, extraFile?: boolean) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  if (file) f.append('file', new Blob([file.bytes], { type: file.type ?? 'application/octet-stream' }), file.name);
  if (extraFile && file) f.append('file', new Blob([file.bytes]), file.name);
  return f;
};
const inTenant = <T>(tenantId: Types.ObjectId, fn: () => Promise<T>) => m.ctx.runWithContext({ tenantId, models: m.legacyModels(), permissions: [] }, fn);
const lastMail = (to: string, template: string) => [...m.outbox.messages].reverse().find((x) => x.to === to && x.template === template)!;

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
let PDF: Uint8Array;
const pdfWith = async (extra = '') => {
  const d = await PDFDocument.create();
  d.addPage([200, 200]).drawText('Insuraa test');
  const bytes = Buffer.from(await d.save());
  return extra ? Buffer.concat([bytes.subarray(0, bytes.length - 6), Buffer.from(extra), bytes.subarray(bytes.length - 6)]) : bytes;
};

let seq = 0;
const agency = async (name: string) => {
  const email = `owner${++seq}@feat.test`;
  const { tenant } = await m.ctx.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: name, owner: { name: `Owner ${seq}`, email, password: 'password123' }, enforceSingleTrial: false }));
  const login = await call('POST', '/v1/auth/login', { body: { email, password: 'password123' } });
  return { tenant, staff: login.json.data.tokens.accessToken as string, ownerId: new Types.ObjectId(login.json.data.user._id as string) };
};
const activate = async (staffToken: string, customerId: Types.ObjectId, email: string) => {
  assert.equal((await call('POST', `/v1/app/customers/${customerId}/app-invitations`, { token: staffToken, staff: true, body: {} })).status, 201);
  const token = lastMail(email, 'customer_invitation').text.match(/app-invite\/([A-Za-z0-9_-]+)/)![1];
  await call('POST', '/v1/customer/auth/invitations/otp', { body: { token } });
  const otp = lastMail(email, 'customer_otp').text.match(/\b(\d{6})\b/)![1];
  const r = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp, password: 'Secure#2026', name: 'Test Customer' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.data.tokens.accessToken as string;
};
const staffLogin = async (email: string) => (await call('POST', '/v1/auth/login', { body: { email, password: 'password123' } })).json.data.tokens.accessToken as string;

let A: Awaited<ReturnType<typeof agency>>;
let B: Awaited<ReturnType<typeof agency>>;
const ids = {} as Record<'priya' | 'ravi' | 'other' | 'p1' | 'p2' | 'pRavi' | 'group' | 'aarav' | 'kiran' | 'meera', Types.ObjectId>;
let priya = '';
let ravi = '';
let kiran = '';
let meera = '';

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_custfeat_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RUN_JOBS: 'false',
    CUSTOMER_DOCUMENTS_DIR: docsDir,
    CUSTOMER_UPLOAD_TMP_DIR: tmpDir,
    CUSTOMER_UPLOAD_MAX_MB: '1',
    PUSH_TRANSPORT: 'outbox',
  });
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.outbox = (await import('../../src/modules/platform/email/email.service.js')).outbox;
  m.pushOutbox = (await import('../../src/modules/platform/customerAccounts/customerPush.js')).pushOutbox;
  m.ctx = await import('../../src/core/context/requestContext.js');
  m.legacyModels = (await import('../../src/core/db/tenantModels.js')).legacyModels;
  m.storage = await import('../../src/modules/tenant/vault/vault.storage.js');
  m.job = await import('../../src/jobs/customerVault.job.js');
  m.env = (await import('../../src/config/env.js')).env;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  const { createApp } = await import('../../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  PDF = await pdfWith();

  A = await agency('Agency Alpha Insurance');
  B = await agency('Agency Beta Brokers');
  for (const [key, email, name] of [['kiran', 'kiran@feat.test', 'Kiran Agent'], ['meera', 'meera@feat.test', 'Meera Agent']] as const) {
    const u = await m.User.create({ name, email, password: 'password123' });
    await m.Membership.create({ userId: u._id, tenantId: A.tenant._id, role: 'agent', status: 'active', joinedAt: new Date() });
    ids[key] = u._id;
  }
  await inTenant(A.tenant._id, async () => {
    const { Customer, Policy, FamilyGroup } = m.legacyModels();
    ids.priya = (await Customer.create({ name: 'Priya Shah', email: 'priya@feat.test', phone: '9876543210', createdBy: A.ownerId }))._id;
    ids.ravi = (await Customer.create({ name: 'Ravi Mehta', email: 'ravi@feat.test', phone: '9876543211', createdBy: A.ownerId }))._id;
    const base = { insurer: 'Star Health', sumInsuredPaise: 50_000_000, premiumPaise: 2_000_000, createdBy: A.ownerId, updatedBy: A.ownerId, status: 'Active' as const };
    ids.p1 = (await Policy.create({ ...base, policyNumber: 'HLT-1', customerId: ids.priya, type: 'Health', startDate: new Date(Date.now() - 355 * DAY), endDate: new Date(Date.now() + 10 * DAY), agentId: ids.kiran }))._id;
    ids.p2 = (await Policy.create({ ...base, policyNumber: 'MOT-2', customerId: ids.priya, type: 'Motor', startDate: new Date(Date.now() - 100 * DAY), endDate: new Date(Date.now() + 200 * DAY) }))._id;
    ids.pRavi = (await Policy.create({ ...base, policyNumber: 'RAV-1', customerId: ids.ravi, type: 'Health', startDate: new Date(Date.now() - 10 * DAY), endDate: new Date(Date.now() + 300 * DAY), agentId: ids.meera }))._id;
    const g = await FamilyGroup.create({ name: 'Shah Family', nameKey: 'shah family', members: [{ name: 'Priya Shah', relationship: 'Self', customerId: ids.priya }, { name: 'Aarav Shah', relationship: 'Brother' }], createdBy: A.ownerId, updatedBy: A.ownerId });
    ids.group = g._id;
    ids.aarav = g.members[1]._id;
  });
  await inTenant(B.tenant._id, async () => {
    ids.other = (await m.legacyModels().Customer.create({ name: 'Other Agency Person', email: 'other@feat.test', phone: '9876500000', createdBy: B.ownerId }))._id;
  });
  priya = await activate(A.staff, ids.priya, 'priya@feat.test');
  ravi = await activate(A.staff, ids.ravi, 'ravi@feat.test');
  kiran = await staffLogin('kiran@feat.test');
  meera = await staffLogin('meera@feat.test');
});

after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
  fs.rmSync(docsDir, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let docId = '';
let pngId = '';

// ===================== Phase 4: vault =====================

test('upload: PDF and PNG accepted (type from content), listed, detailed; files only inside the private root', async () => {
  const up = await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'identity', name: 'PAN card', expiryDate: '2030-01-01' }, { name: '../../evil.pdf', bytes: PDF, type: 'image/png' }) });
  assert.equal(up.status, 201, JSON.stringify(up.json));
  docId = up.json.data.id;
  assert.equal(up.json.data.mimeType, 'application/pdf', 'type decided by content, not the client header');
  assert.equal(up.json.data.version, 1);
  assert.equal(up.json.data.versions[0].scanStatus, 'skipped_dev');
  const png = await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'medical' }, { name: 'report.png', bytes: PNG }) });
  assert.equal(png.status, 201, JSON.stringify(png.json));
  pngId = png.json.data.id;
  assert.equal(png.json.data.name, 'report');
  const list = await call('GET', '/v1/customer/documents', { token: priya });
  assert.deepEqual(list.json.data.map((d: any) => d.name).sort(), ['PAN card', 'report']);
  assert.equal((await call('GET', '/v1/customer/documents?category=identity', { token: priya })).json.data.length, 1);
  assert.equal((await call('GET', '/v1/customer/documents?q=pan', { token: priya })).json.data.length, 1);
  const summary = await call('GET', '/v1/customer/vault', { token: priya });
  assert.equal(summary.json.data.total, 2);
  assert.ok(summary.json.data.usedBytes > 0);
  // Every stored file is under the root; nothing was written next to it.
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  for (const f of files(docsDir)) assert.match(path.relative(docsDir, f).replace(/\\/g, '/'), /^[a-f0-9]{24}\/[a-f0-9]{24}\/[a-f0-9]{24}\/[a-f0-9]{24}\.bin$/);
  assert.ok(!fs.existsSync(path.join(path.dirname(docsDir), 'evil.pdf')));
  assert.deepEqual(fs.readdirSync(tmpDir), [], 'temp uploads are removed after every request');
  assert.equal((await call('GET', '/v1/customer/documents', { token: ravi })).json.data.length, 0, 'another customer sees nothing');
});

test('malicious and unsupported uploads are refused; temp folder stays clean', async () => {
  const cases: [string, Uint8Array, number, string][] = [
    ['virus.pdf', Buffer.from('MZ\x90\x00 this is an exe'), 415, 'FILE_TYPE_NOT_ALLOWED'],
    ['picture.pdf', PNG, 415, 'FILE_CONTENT_MISMATCH'],
    ['script.pdf', await pdfWith('\n/JavaScript (app.alert(1))\n'), 422, 'FILE_ACTIVE_CONTENT'],
    ['launch.pdf', await pdfWith('\n/Launch << /F (cmd.exe) >>\n'), 422, 'FILE_ACTIVE_CONTENT'],
    ['empty.pdf', new Uint8Array(0), 422, 'FILE_UNREADABLE'],
    ['broken.pdf', Buffer.from('%PDF-1.4\nnot really a pdf'), 422, 'FILE_UNREADABLE'],
    ['polyglot.png', Buffer.concat([PNG, Buffer.from('PK\x03\x04zipdata')]), 422, 'FILE_UNREADABLE'],
    ['page.html', Buffer.from('<html><script>alert(1)</script></html>'), 415, 'FILE_TYPE_NOT_ALLOWED'],
    ['big.pdf', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1.2 * 1024 * 1024, 32)]), 413, 'FILE_TOO_LARGE'],
  ];
  for (const [name, bytes, status, code] of cases) {
    const r = await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'other' }, { name, bytes }) });
    assert.equal(r.status, status, `${name}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, code, name);
  }
  assert.equal((await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'other' }, { name: 'a.pdf', bytes: PDF }, true) })).status, 400, 'two files');
  assert.equal((await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'other', ownerCustomerId: ids.ravi.toString() }, { name: 'a.pdf', bytes: PDF }) })).status, 400, 'owner can’t be steered');
  assert.equal((await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'nonsense' }, { name: 'a.pdf', bytes: PDF }) })).status, 400);
  assert.equal((await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'other', relatedPolicyId: ids.pRavi.toString() }, { name: 'a.pdf', bytes: PDF }) })).json.code, 'POLICY_NOT_FOUND');
  assert.equal((await call('GET', '/v1/customer/documents', { token: priya })).json.data.length, 2, 'nothing was stored');
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('a file flagged by the malware scanner is blocked and not stored', async () => {
  m.storage.setScanner({ name: 'test', scan: async () => 'infected' });
  try {
    const r = await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'other' }, { name: 'eicar.pdf', bytes: PDF }) });
    assert.equal(r.status, 422);
    assert.equal(r.json.code, 'FILE_BLOCKED');
  } finally {
    m.storage.setScanner(null);
  }
  assert.equal((await call('GET', '/v1/customer/documents', { token: priya })).json.data.length, 2);
});

test('scan off (MALWARE_SCAN_MODE=off): in production an unscanned upload opens; a dev_skip one does not', async () => {
  const appEnv = m.env.APP_ENV;
  const ids: string[] = [];
  try {
    m.storage.setScanner({ name: 'off', scan: async () => 'not_scanned' });
    const up = await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'other' }, { name: 'noscan.pdf', bytes: PDF }) });
    assert.equal(up.status, 201, JSON.stringify(up.json));
    ids.push(up.json.data.id);
    m.storage.setScanner({ name: 'dev_skip', scan: async () => 'skipped_dev' });
    const dev = await call('POST', '/v1/customer/documents', { token: priya, form: form({ category: 'other' }, { name: 'devskip.pdf', bytes: PDF }) });
    assert.equal(dev.status, 201, JSON.stringify(dev.json));
    ids.push(dev.json.data.id);
    m.env.APP_ENV = 'production';
    const list = (await call('GET', '/v1/customer/documents', { token: priya })).json.data as { id: string; scanStatus: string; available: boolean }[];
    const noscan = list.find((d) => d.id === ids[0])!;
    assert.equal(noscan.scanStatus, 'not_scanned');
    assert.equal(noscan.available, true);
    assert.equal(list.find((d) => d.id === ids[1])!.available, false, 'dev_skip files stay closed in production');
    const c = await call('GET', `/v1/customer/documents/${ids[0]}/content?disposition=attachment`, { token: priya });
    assert.equal(c.status, 200);
    assert.ok(c.text.startsWith('%PDF-'));
  } finally {
    m.env.APP_ENV = appEnv;
    m.storage.setScanner(null);
    for (const id of ids) await call('DELETE', `/v1/customer/documents/${id}`, { token: priya });
  }
});

test('owner download: safe headers; versions; metadata edit; another customer gets 404 everywhere', async () => {
  const c = await call('GET', `/v1/customer/documents/${docId}/content?disposition=attachment`, { token: priya });
  assert.equal(c.status, 200);
  assert.ok(c.text.startsWith('%PDF-'));
  assert.equal(c.headers.get('cache-control'), 'private, no-store');
  assert.equal(c.headers.get('x-content-type-options'), 'nosniff');
  assert.match(c.headers.get('content-disposition') ?? '', /^attachment; filename="PAN card\.pdf"/);
  const v2 = await call('POST', `/v1/customer/documents/${docId}/versions`, { token: priya, form: form({}, { name: 'pan-new.pdf', bytes: await pdfWith('\n% v2\n') }) });
  assert.equal(v2.status, 201, JSON.stringify(v2.json));
  assert.equal(v2.json.data.version, 2);
  assert.deepEqual(v2.json.data.versions.map((v: any) => v.version), [2, 1]);
  assert.equal((await call('GET', `/v1/customer/documents/${docId}/content?version=1`, { token: priya })).status, 200);
  const edit = await call('PATCH', `/v1/customer/documents/${docId}`, { token: priya, body: { name: 'PAN card (updated)', category: 'identity', notes: 'Original copy' } });
  assert.equal(edit.json.data.name, 'PAN card (updated)');
  for (const [method, p] of [['GET', ''], ['GET', '/content'], ['GET', '/activity'], ['PATCH', ''], ['DELETE', '']] as const) {
    const r = await call(method, `/v1/customer/documents/${docId}${p}`, { token: ravi, body: method === 'PATCH' ? { name: 'x' } : undefined });
    assert.equal(r.status, 404, `${method} ${p}`);
  }
  assert.equal((await call('POST', `/v1/customer/documents/${docId}/grants`, { token: ravi, body: { userId: ids.meera.toString() } })).status, 404);
  const activity = await call('GET', `/v1/customer/documents/${docId}/activity`, { token: priya });
  assert.deepEqual(activity.json.data.map((a: any) => a.action).slice(0, 4), ['renamed', 'viewed', 'version_added', 'downloaded']);
});

test('no automatic staff access: the agency owner and agents see nothing until the customer shares', async () => {
  for (const token of [A.staff, kiran, meera]) {
    const r = await call('GET', '/v1/app/shared-documents', { token, staff: true });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data, []);
  }
  // Customer tokens can't use staff routes and vice versa.
  assert.ok([401, 403].includes((await call('GET', '/v1/app/shared-documents', { token: priya })).status));
  assert.equal((await call('GET', '/v1/customer/documents', { token: A.staff })).status, 403);
});

let requestId = '';
test('agent document request: pending grants nothing; approval does; view-only; revocation is immediate', async () => {
  const create = await call('POST', '/v1/app/document-requests', { token: kiran, staff: true, body: { customerId: ids.priya.toString(), title: 'PAN card', category: 'identity', reason: 'Needed for the renewal', download: false } });
  assert.equal(create.status, 201, JSON.stringify(create.json));
  requestId = create.json.data.id;
  assert.equal((await call('POST', '/v1/app/document-requests', { token: meera, staff: true, body: { customerId: ids.priya.toString(), title: 'PAN', category: 'identity', reason: 'Not my customer' } })).status, 404, 'agents only ask their own customers');
  assert.deepEqual((await call('GET', '/v1/app/shared-documents', { token: kiran, staff: true })).json.data, [], 'a pending request grants nothing');

  const mine = await call('GET', '/v1/customer/document-requests?status=open', { token: priya });
  assert.equal(mine.json.data[0].requestedBy.name, 'Kiran Agent');
  assert.equal((await call('POST', `/v1/customer/document-requests/${requestId}/approve`, { token: priya, body: { documentId: docId, download: true } })).json.code, 'PERMISSIONS_EXCEED_REQUEST');
  assert.equal((await call('POST', `/v1/customer/document-requests/${requestId}/approve`, { token: ravi, body: { documentId: docId } })).status, 404);
  const ok = await call('POST', `/v1/customer/document-requests/${requestId}/approve`, { token: priya, body: { documentId: docId, download: false } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.data.status, 'Approved');
  assert.equal((await call('POST', `/v1/customer/document-requests/${requestId}/approve`, { token: priya, body: { documentId: docId } })).json.code, 'REQUEST_NOT_PENDING');

  const shared = await call('GET', '/v1/app/shared-documents', { token: kiran, staff: true });
  assert.equal(shared.json.data.length, 1);
  const grantId = shared.json.data[0].grantId;
  assert.equal(shared.json.data[0].version, 2);
  const view = await call('GET', `/v1/app/shared-documents/${grantId}/content`, { token: kiran, staff: true });
  assert.equal(view.status, 200);
  assert.ok(view.text.startsWith('%PDF-'));
  assert.equal((await call('GET', `/v1/app/shared-documents/${grantId}/content?disposition=attachment`, { token: kiran, staff: true })).status, 403, 'view-only');
  for (const token of [meera, A.staff]) assert.equal((await call('GET', `/v1/app/shared-documents/${grantId}/content`, { token, staff: true })).status, 404, 'only the grantee');
  assert.equal((await call('POST', `/v1/app/document-requests/${requestId}/fulfil`, { token: kiran, staff: true })).status, 200);

  // A newer version is not visible to the existing grant (pinned to v2).
  await call('POST', `/v1/customer/documents/${docId}/versions`, { token: priya, form: form({}, { name: 'pan-3.pdf', bytes: await pdfWith('\n% v3\n') }) });
  assert.equal((await call('GET', '/v1/app/shared-documents', { token: kiran, staff: true })).json.data[0].version, 2);

  const revoke = await call('POST', `/v1/customer/grants/${grantId}/revoke`, { token: priya });
  assert.equal(revoke.json.data.status, 'revoked');
  assert.equal((await call('GET', `/v1/app/shared-documents/${grantId}/content`, { token: kiran, staff: true })).status, 404, 'revoked: refused on the very next request');
  assert.equal((await call('GET', `/v1/customer/document-requests/${requestId}`, { token: priya })).json.data.status, 'Revoked');
  const act = (await call('GET', `/v1/customer/documents/${docId}/activity`, { token: priya })).json.data.map((a: any) => a.action);
  for (const a of ['request_approved', 'viewed', 'request_fulfilled', 'grant_revoked', 'access_denied']) assert.ok(act.includes(a), a);
});

test('customer sharing: only agents/managers of their agency, expiry and deletion end access', async () => {
  const targets = await call('GET', '/v1/customer/share-targets', { token: priya });
  const names = targets.json.data.map((t: any) => t.name);
  assert.ok(names.includes('Kiran Agent'));
  assert.ok(!names.includes('Meera Agent'), 'an agent of other customers is not offered');
  assert.equal((await call('POST', `/v1/customer/documents/${pngId}/grants`, { token: priya, body: { userId: ids.meera.toString() } })).json.code, 'INVALID_SHARE_TARGET');
  const g = await call('POST', `/v1/customer/documents/${pngId}/grants`, { token: priya, body: { userId: ids.kiran.toString(), download: true, expiresInDays: 7 } });
  assert.equal(g.status, 201, JSON.stringify(g.json));
  assert.equal((await call('GET', `/v1/app/shared-documents/${g.json.data.id}/content?disposition=attachment`, { token: kiran, staff: true })).status, 200);
  await inTenant(A.tenant._id, async () => {
    await m.legacyModels().DocumentGrant.updateOne({ _id: new Types.ObjectId(g.json.data.id) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  });
  assert.equal((await call('GET', `/v1/app/shared-documents/${g.json.data.id}/content`, { token: kiran, staff: true })).status, 404, 'expired without any job');
  const g2 = await call('POST', `/v1/customer/documents/${pngId}/grants`, { token: priya, body: { userId: ids.kiran.toString() } });
  assert.equal((await call('DELETE', `/v1/customer/documents/${pngId}`, { token: priya })).json.data.grantsRevoked, 1);
  assert.equal((await call('GET', `/v1/app/shared-documents/${g2.json.data.id}/content`, { token: kiran, staff: true })).status, 404);
  assert.equal((await call('GET', `/v1/customer/documents/${pngId}`, { token: priya })).status, 404);
});

test('purge removes deleted files after the retention period; activity is append-only; store refuses forged keys', async () => {
  await inTenant(A.tenant._id, async () => {
    await m.legacyModels().VaultDocument.updateOne({ _id: new Types.ObjectId(pngId) }, { $set: { purgeAfter: new Date(Date.now() - 1000) } });
  });
  assert.ok((await m.job.purgeDeletedDocuments()) >= 1);
  const doc = await inTenant(A.tenant._id, async () => await m.legacyModels().VaultDocument.findById(pngId).lean());
  assert.ok(doc!.versions.every((v) => v.removedAt));
  await assert.rejects(() => inTenant(A.tenant._id, async () => await m.legacyModels().DocumentActivity.updateOne({}, { $set: { action: 'viewed' } })), /append-only/);
  await assert.rejects(() => inTenant(A.tenant._id, async () => await m.legacyModels().DocumentActivity.deleteMany({})), /append-only/);
  const store = new m.storage.LocalVaultStore(docsDir);
  const id = new Types.ObjectId().toString();
  for (const key of [`../../${id}/${id}/${id}`, `${id}/${id}/${id}/..`, 'a/b/c/d', `${id}/${id}/${id}/${id}/x`]) {
    await assert.rejects(() => store.open(key), /Invalid|escapes/, key);
  }
});

test('ClamAV client: OK -> clean, FOUND -> infected, no daemon -> error', async () => {
  const fake = (answer: string) =>
    new Promise<net.Server>((resolve) => {
      const s = net.createServer((sock) => {
        let got = Buffer.alloc(0);
        sock.on('data', (d) => {
          got = Buffer.concat([got, d]);
          if (got.subarray(-4).equals(Buffer.alloc(4))) sock.end(answer);
        });
      });
      s.listen(0, () => resolve(s));
    });
  const file = path.join(tmpDir, 'scan-me.bin');
  fs.writeFileSync(file, PDF);
  for (const [answer, expected] of [['stream: OK\0', 'clean'], ['stream: Eicar-Test-Signature FOUND\0', 'infected']] as const) {
    const s = await fake(answer);
    const result = await new m.storage.ClamAvScanner('127.0.0.1', (s.address() as AddressInfo).port, 5000).scan(file);
    s.close();
    assert.equal(result, expected);
  }
  assert.equal(await new m.storage.ClamAvScanner('127.0.0.1', 1, 2000).scan(file), 'error');
  fs.rmSync(file);
});

// ===================== Phase 5: customer requests =====================

test('profile change: nothing changes until staff approve; reject keeps the record; duplicates refused', async () => {
  const r = await call('POST', '/v1/customer/requests', { token: priya, body: { type: 'profile_update', payload: { email: 'priya.new@feat.test', address: { city: 'Surat', zipCode: '395001' } }, note: 'Moved' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.data.current.email, 'priya@feat.test');
  assert.equal((await call('POST', '/v1/customer/requests', { token: priya, body: { type: 'profile_update', payload: { email: 'x@feat.test' } } })).json.code, 'DUPLICATE_REQUEST');
  assert.equal((await inTenant(A.tenant._id, async () => await m.legacyModels().Customer.findById(ids.priya).lean()))!.email, 'priya@feat.test', 'not applied yet');
  assert.equal((await call('GET', '/v1/app/customer-requests?status=open', { token: meera, staff: true })).json.data.length, 0, 'other agents don’t see it');
  assert.equal((await call('POST', `/v1/app/customer-requests/${r.json.data.id}/approve`, { token: meera, staff: true, body: {} })).status, 404);
  const ok = await call('POST', `/v1/app/customer-requests/${r.json.data.id}/approve`, { token: A.staff, staff: true, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const c = (await inTenant(A.tenant._id, async () => await m.legacyModels().Customer.findById(ids.priya).lean()))!;
  assert.equal(c.email, 'priya.new@feat.test');
  assert.equal(c.address?.city, 'Surat');
  const r2 = await call('POST', '/v1/customer/requests', { token: priya, body: { type: 'profile_update', payload: { phone: '9999999999' } } });
  assert.equal((await call('POST', `/v1/app/customer-requests/${r2.json.data.id}/reject`, { token: A.staff, staff: true, body: {} })).status, 400, 'a reason is required');
  const rej = await call('POST', `/v1/app/customer-requests/${r2.json.data.id}/reject`, { token: A.staff, staff: true, body: { reason: 'Please call us to verify the new number' } });
  assert.equal(rej.json.data.status, 'Rejected');
  assert.equal((await call('GET', `/v1/customer/requests/${r2.json.data.id}`, { token: priya })).json.data.decision.reason, 'Please call us to verify the new number');
  assert.equal((await inTenant(A.tenant._id, async () => await m.legacyModels().Customer.findById(ids.priya).lean()))!.phone, '9876543210');
  assert.equal((await call('GET', `/v1/customer/requests/${r2.json.data.id}`, { token: ravi })).status, 404);
});

test('family requests: add, relationship correction and removal are applied only on approval; cancel works', async () => {
  const add = await call('POST', '/v1/customer/requests', { token: priya, body: { type: 'family_add', familyGroupId: ids.group.toString(), payload: { name: 'Kavya Shah', relationship: 'Daughter', dateOfBirth: '2018-03-02' } } });
  assert.equal(add.status, 201, JSON.stringify(add.json));
  assert.equal((await call('POST', '/v1/customer/requests', { token: ravi, body: { type: 'family_add', familyGroupId: ids.group.toString(), payload: { name: 'X Y', relationship: 'Son' } } })).status, 404, 'not Ravi’s family');
  assert.equal((await call('POST', `/v1/app/customer-requests/${add.json.data.id}/approve`, { token: A.staff, staff: true, body: {} })).status, 200);
  const rel = await call('POST', '/v1/customer/requests', { token: priya, body: { type: 'relationship_correction', familyGroupId: ids.group.toString(), memberId: ids.aarav.toString(), payload: { relationship: 'Son' } } });
  assert.equal((await call('POST', `/v1/app/customer-requests/${rel.json.data.id}/approve`, { token: A.staff, staff: true, body: {} })).status, 200);
  const members = (await inTenant(A.tenant._id, async () => await m.legacyModels().FamilyGroup.findById(ids.group).lean()))!.members;
  assert.ok(members.some((x) => x.name === 'Kavya Shah' && x.relationship === 'Daughter'));
  assert.equal(members.find((x) => x._id.equals(ids.aarav))!.relationship, 'Son');
  const self = members.find((x) => x.customerId?.equals(ids.priya))!;
  assert.equal((await call('POST', '/v1/customer/requests', { token: priya, body: { type: 'family_remove', familyGroupId: ids.group.toString(), memberId: self._id.toString() } })).json.code, 'CANNOT_REMOVE_SELF');
  const rm = await call('POST', '/v1/customer/requests', { token: priya, body: { type: 'family_remove', familyGroupId: ids.group.toString(), memberId: ids.aarav.toString() } });
  assert.equal((await call('POST', `/v1/customer/requests/${rm.json.data.id}/cancel`, { token: priya })).json.data.status, 'Cancelled');
  assert.equal((await call('POST', `/v1/app/customer-requests/${rm.json.data.id}/approve`, { token: A.staff, staff: true, body: {} })).json.code, 'REQUEST_NOT_PENDING');
  assert.ok((await inTenant(A.tenant._id, async () => await m.legacyModels().FamilyGroup.findById(ids.group).lean()))!.members.some((x) => x._id.equals(ids.aarav)), 'cancelled: still there');
  const list = await call('GET', '/v1/customer/requests', { token: priya });
  assert.ok(list.json.data.length >= 5);
});

// ===================== Phase 6: notifications =====================

test('notifications: events, renewal reminder (deduplicated), read state, preferences, push outbox', async () => {
  const dev = await call('POST', '/v1/customer/me/devices', { token: priya, body: { platform: 'android', token: 'fcm-test-token-1234567890abcdef' } });
  assert.equal(dev.status, 200);
  const before = m.pushOutbox.messages.length;
  const r1 = await call('GET', '/v1/customer/notifications', { token: priya });
  assert.equal(r1.status, 200);
  const types = r1.json.data.map((n: any) => n.type);
  for (const t of ['document_request', 'document_request_fulfilled', 'customer_request_approved', 'customer_request_rejected', 'renewal_due']) assert.ok(types.includes(t), t);
  const renewal = r1.json.data.find((n: any) => n.type === 'renewal_due');
  assert.equal(renewal.entity.kind, 'policy');
  assert.ok(!JSON.stringify(r1.json.data).includes('PAN card'), 'no document names in notifications');
  const r2 = await call('GET', '/v1/customer/notifications', { token: priya });
  assert.equal(r2.json.data.length, r1.json.data.length, 'reminders are not duplicated');
  assert.ok(m.pushOutbox.messages.length > before, 'push queued in the development outbox');
  const unread = (await call('GET', '/v1/customer/notifications/unread-count', { token: priya })).json.data.unread;
  assert.ok(unread > 0);
  assert.equal((await call('POST', `/v1/customer/notifications/${renewal.id}/read`, { token: priya })).status, 200);
  assert.equal((await call('GET', '/v1/customer/notifications/unread-count', { token: priya })).json.data.unread, unread - 1);
  assert.equal((await call('POST', `/v1/customer/notifications/${renewal.id}/read`, { token: ravi })).status, 404, 'another customer’s notification');
  await call('POST', '/v1/customer/notifications/read-all', { token: priya });
  assert.equal((await call('GET', '/v1/customer/notifications?unread=true', { token: priya })).json.data.length, 0);
  const prefs = await call('PATCH', '/v1/customer/me/notification-preferences', { token: priya, body: { claims: false } });
  assert.equal(prefs.json.data.claims, false);
  assert.equal((await call('GET', '/v1/customer/me/notification-preferences', { token: priya })).json.data.renewals, true);
});

// ===================== Phase 7: claim assistance =====================

test('claim assistance: own policy only; attachments visible to the agency team; info request and reply; closing ends access', async () => {
  assert.equal((await call('POST', '/v1/customer/claim-assistance', { token: priya, body: { policyId: ids.pRavi.toString(), claimType: 'hospitalisation', incidentDate: '2026-11-01', description: 'Not my policy at all' } })).json.code, 'POLICY_NOT_FOUND');
  assert.equal((await call('POST', '/v1/customer/claim-assistance', { token: priya, body: { policyId: ids.p1.toString(), claimType: 'hospitalisation', incidentDate: '2099-01-01', description: 'Future incident date' } })).status, 400);
  const claimsBefore = await inTenant(A.tenant._id, async () => await m.legacyModels().Claim.countDocuments({}));
  const c = await call('POST', '/v1/customer/claim-assistance', { token: priya, body: { policyId: ids.p1.toString(), claimType: 'hospitalisation', incidentDate: '2026-11-10', description: 'Admitted for dengue for three days', estimatedAmountPaise: 4_500_000, documentIds: [docId] } });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  assert.match(c.json.data.reference, /^CA-\d{8}-[0-9A-F]{6}$/);
  assert.equal(c.json.data.messages[0].attachments.length, 1);
  const id = c.json.data.id;

  assert.equal((await call('GET', `/v1/app/claim-assistance/${id}`, { token: meera, staff: true })).status, 404, 'agent of another customer');
  const staffView = await call('GET', `/v1/app/claim-assistance/${id}`, { token: kiran, staff: true });
  assert.equal(staffView.status, 200);
  assert.equal(staffView.json.data.customerName, 'Priya Shah');
  const grantId = staffView.json.data.messages[0].attachments[0].grantId;
  assert.equal((await call('GET', `/v1/app/shared-documents/${grantId}/content`, { token: kiran, staff: true })).status, 200, 'attachment opens for the agency team');
  assert.equal((await call('GET', `/v1/app/shared-documents/${grantId}/content`, { token: meera, staff: true })).status, 404);

  const ask = await call('POST', `/v1/app/claim-assistance/${id}/messages`, { token: kiran, staff: true, body: { text: 'Please share the discharge summary.', requestInfo: true } });
  assert.equal(ask.json.data.status, 'InfoRequested');
  const mine = await call('GET', `/v1/customer/claim-assistance/${id}`, { token: priya });
  assert.equal(mine.json.data.awaitingCustomer, true);
  assert.equal(mine.json.data.messages.at(-1).from.name, 'Kiran Agent');
  const reply = await call('POST', `/v1/customer/claim-assistance/${id}/messages`, { token: priya, body: { text: 'Attached again, discharge summary to follow.', documentIds: [docId] } });
  assert.equal(reply.json.data.status, 'InReview');
  assert.equal((await call('POST', `/v1/customer/claim-assistance/${id}/messages`, { token: ravi, body: { text: 'hi' } })).status, 404);
  assert.equal((await call('POST', `/v1/app/claim-assistance/${id}/status`, { token: kiran, staff: true, body: { status: 'Submitted' } })).status, 400);
  const closed = await call('POST', `/v1/app/claim-assistance/${id}/status`, { token: kiran, staff: true, body: { status: 'Closed', note: 'Claim filed with the insurer by phone.' } });
  assert.equal(closed.json.data.status, 'Closed');
  assert.equal((await call('GET', `/v1/app/shared-documents/${grantId}/content`, { token: kiran, staff: true })).status, 404, 'closing ends access to attachments');
  assert.equal(await inTenant(A.tenant._id, async () => await m.legacyModels().Claim.countDocuments({})), claimsBefore, 'insurer claims are never created or changed');
  const notes = (await call('GET', '/v1/customer/notifications', { token: priya })).json.data.map((n: any) => n.type);
  assert.ok(notes.includes('claim_assist_update') && notes.includes('claim_assist_message'));
});

test('cross-agency isolation for every Phase 4-7 route', async () => {
  const otherStaff = B.staff;
  assert.equal((await call('POST', '/v1/app/document-requests', { token: otherStaff, staff: true, body: { customerId: ids.priya.toString(), title: 'PAN', category: 'identity', reason: 'Cross agency' } })).status, 404);
  assert.deepEqual((await call('GET', '/v1/app/customer-requests', { token: otherStaff, staff: true })).json.data, []);
  assert.deepEqual((await call('GET', '/v1/app/claim-assistance', { token: otherStaff, staff: true })).json.data, []);
  assert.deepEqual((await call('GET', '/v1/app/shared-documents', { token: otherStaff, staff: true })).json.data, []);
});
