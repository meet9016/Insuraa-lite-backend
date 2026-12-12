/**
 * Google Drive storage, end to end over real HTTP: the Insuraa backend (in-memory MongoDB) and a fake
 * Google served over HTTP on localhost (tests/support/runMockGoogleDrive.ts). Made-up data only;
 * GOOGLE_DRIVE_STORAGE_MODE=mock, so nothing can reach the real Google.
 *
 * Agencies A and B (owners are admins: storage.manage), a staff member of A (no storage.manage).
 * Covers: connect (consent redirect, state, browser cookie, single use), encrypted refresh token,
 * folder layout, copy + checksum + server copy removal, preview/download through Insuraa, existing
 * server documents untouched, storage full, checksum mismatch, revoked access and reconnect,
 * disconnect and reconnect, one account per agency / one agency per account, tenant isolation,
 * Drive trash on purge, the customer vault never queued, the gate turned off, no secrets in answers.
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
import { PDFDocument } from 'pdf-lib';
import { MOCK_CLIENT_ID, MockGoogleDrive } from '../support/mockGoogleDrive.js';
import { serveMockGoogleDrive } from '../support/runMockGoogleDrive.js';

let rs: MongoMemoryReplSet;
let server: Server;
let base = '';
let google: MockGoogleDrive;
let closeGoogle: () => Promise<void>;
const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-drive-docs-'));
const policyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-drive-policy-'));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-drive-tmp-'));

const m = {} as {
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  Credential: typeof import('../../src/modules/platform/credentials/credential.model.js').Credential;
  AuditLog: typeof import('../../src/modules/platform/audit/auditLog.model.js').AuditLog;
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  ctx: typeof import('../../src/core/context/requestContext.js');
  legacyModels: typeof import('../../src/core/db/tenantModels.js').legacyModels;
  storage: typeof import('../../src/modules/platform/storage/storageModels.js');
  runtime: typeof import('../../src/modules/platform/storage/driveRuntime.js');
  docs: typeof import('../../src/modules/platform/storage/driveDocuments.js');
  sync: typeof import('../../src/jobs/driveSync.job.js');
  vaultJob: typeof import('../../src/jobs/customerVault.job.js');
  vault: typeof import('../../src/modules/tenant/vault/vault.storage.js');
  policyDocs: typeof import('../../src/modules/tenant/policies/policyDocuments.js');
  DriveGate: typeof import('../../src/modules/platform/storage/googleDrive/driveGate.js').DriveGate;
};

type Res = { status: number; json: any; text: string; bytes: Buffer; headers: Headers };
const call = async (method: string, p: string, opts: { token?: string; body?: unknown; form?: FormData; cookie?: string } = {}): Promise<Res> => {
  const tid = opts.token ? JSON.parse(Buffer.from(opts.token.split('.')[1], 'base64url').toString()).tid : undefined;
  const r = await fetch(base + p, {
    method,
    redirect: 'manual',
    headers: { ...(opts.form ? {} : { 'Content-Type': 'application/json' }), ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...(tid ? { 'X-Tenant-Id': tid } : {}), ...(opts.cookie ? { Cookie: opts.cookie } : {}) },
    body: opts.form ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const bytes = Buffer.from(await r.arrayBuffer());
  const text = bytes.toString('utf8');
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    // binary
  }
  return { status: r.status, json, text, bytes, headers: r.headers };
};

const pdf = async (label: string) => {
  const d = await PDFDocument.create();
  d.addPage([200, 200]).drawText(label);
  return Buffer.from(await d.save());
};
const upload = async (token: string, customerId: Types.ObjectId, bytes: Buffer, fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  f.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), `${fields.name ?? 'doc'}.pdf`);
  const r = await call('POST', `/v1/app/customers/${customerId}/files`, { token, form: f });
  assert.equal(r.status, 201, r.text);
  return r.json.data as { _id: string; storage: string };
};
const files = async (token: string, customerId: Types.ObjectId) => (await call('GET', `/v1/app/customers/${customerId}/files`, { token })).json.data as { _id: string; name: string; storage: string; source: string }[];
const content = (token: string, customerId: Types.ObjectId, fileId: string) => call('GET', `/v1/app/customers/${customerId}/files/${fileId}/content`, { token });

// Awaited inside the context: a Mongoose query only runs (tenant-scoped) when awaited.
const inTenant = <T>(tenantId: Types.ObjectId, fn: () => PromiseLike<T>): Promise<T> => m.ctx.runWithContext({ tenantId, models: m.legacyModels(), permissions: [] }, async () => await fn());
const tenantDoc = async (id: Types.ObjectId) => (await m.Tenant.findById(id).lean()) as any;
const syncNow = async (who: { tenant: { _id: Types.ObjectId } }, at = new Date()) => m.sync.syncTenantDocuments(await tenantDoc(who.tenant._id), at);

let seq = 0;
const agency = async (name: string) => {
  const email = `owner${++seq}@drive.test`;
  const { tenant } = await m.ctx.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: name, owner: { name: `Owner ${seq}`, email, password: 'password123' }, enforceSingleTrial: false }));
  const login = await call('POST', '/v1/auth/login', { body: { email, password: 'password123' } });
  return { tenant, token: login.json.data.tokens.accessToken as string, ownerId: new Types.ObjectId(login.json.data.user._id as string) };
};

/** The browser part of the flow: start, Google's consent redirect, the callback with or without the cookie. */
const connect = async (token: string, opts: { withCookie?: boolean; replay?: boolean } = {}) => {
  const start = await call('POST', '/v1/app/storage/google-drive/connect', { token });
  assert.equal(start.status, 200, start.text);
  const setCookie = start.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /insuraa_gd=[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/api\/v1\/storage\/google-drive; Expires=[^;]+; HttpOnly; SameSite=Lax/);
  const cookie = setCookie.split(';')[0];
  const consent = await fetch(start.json.data.url, { redirect: 'manual' });
  assert.equal(consent.status, 302);
  const callback = new URL(consent.headers.get('location')!);
  assert.equal(callback.pathname, '/api/v1/storage/google-drive/callback');
  const finish = () => call('GET', `${callback.pathname.replace('/api', '')}${callback.search}`, { cookie: opts.withCookie === false ? undefined : cookie });
  const r = await finish();
  assert.equal(r.status, 303);
  const target = new URL(r.headers.get('location')!);
  const again = opts.replay ? new URL((await finish()).headers.get('location')!) : null;
  return { target, again, start };
};

let A: Awaited<ReturnType<typeof agency>>;
let B: Awaited<ReturnType<typeof agency>>;
let staffA = '';
const ids = {} as Record<'aCustomer' | 'bCustomer' | 'aPolicy', Types.ObjectId>;
let oldFileId = '';
let oldBytes: Buffer;
let hooks: Parameters<typeof import('../../src/modules/platform/storage/driveRuntime.js').setDriveTestHooks>[0] = {};

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const served = await serveMockGoogleDrive();
  google = served.drive;
  closeGoogle = served.close;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_drive_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RUN_JOBS: 'false',
    CUSTOMER_DOCUMENTS_DIR: docsDir,
    CUSTOMER_UPLOAD_TMP_DIR: tmpDir,
    POLICY_DOCUMENTS_DIR: policyDir,
    GOOGLE_DRIVE_STORAGE_MODE: 'mock',
    GOOGLE_DRIVE_API_BASE_URL: served.url,
    GOOGLE_OAUTH_CLIENT_ID: MOCK_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: 'local-mock-secret-not-real',
    CLIENT_URL: 'http://localhost:3000',
  });
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.Credential = (await import('../../src/modules/platform/credentials/credential.model.js')).Credential;
  m.AuditLog = (await import('../../src/modules/platform/audit/auditLog.model.js')).AuditLog;
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.ctx = await import('../../src/core/context/requestContext.js');
  m.legacyModels = (await import('../../src/core/db/tenantModels.js')).legacyModels;
  m.storage = await import('../../src/modules/platform/storage/storageModels.js');
  m.runtime = await import('../../src/modules/platform/storage/driveRuntime.js');
  m.docs = await import('../../src/modules/platform/storage/driveDocuments.js');
  m.sync = await import('../../src/jobs/driveSync.job.js');
  m.vaultJob = await import('../../src/jobs/customerVault.job.js');
  m.vault = await import('../../src/modules/tenant/vault/vault.storage.js');
  m.policyDocs = await import('../../src/modules/tenant/policies/policyDocuments.js');
  m.DriveGate = (await import('../../src/modules/platform/storage/googleDrive/driveGate.js')).DriveGate;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  const { createApp } = await import('../../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}/api`;
  // The callback is on this test server's port (known only now); fast retries. The gate comes from the environment.
  hooks = { oauth: { clientId: MOCK_CLIENT_ID, clientSecret: 'local-mock-secret-not-real', redirectUri: `http://127.0.0.1:${port}/api/v1/storage/google-drive/callback` }, client: { retryBaseMs: 1, sleep: async () => undefined, maxRetries: 2 } };
  m.runtime.setDriveTestHooks(hooks);

  A = await agency('Alpha Insurance');
  B = await agency('Beta Brokers');
  const staff = await m.User.create({ name: 'Sam Staff', email: 'sam@drive.test', password: 'password123' });
  await m.Membership.create({ userId: staff._id, tenantId: A.tenant._id, role: 'staff', status: 'active', joinedAt: new Date() });
  staffA = (await call('POST', '/v1/auth/login', { body: { email: 'sam@drive.test', password: 'password123' } })).json.data.tokens.accessToken;
  await inTenant(A.tenant._id, async () => {
    const { Customer, Policy } = m.legacyModels();
    ids.aCustomer = (await Customer.create({ name: 'Asha Rao', phone: '9876543210', createdBy: A.ownerId }))._id;
    ids.aPolicy = (await Policy.create({ policyNumber: 'POL-A-001', customerId: ids.aCustomer, type: 'Health', insurer: 'Star', sumInsuredPaise: 1, premiumPaise: 1, startDate: new Date(), endDate: new Date(Date.now() + 300 * 86_400_000), status: 'Active', createdBy: A.ownerId, updatedBy: A.ownerId }))._id;
  });
  await inTenant(B.tenant._id, async () => {
    ids.bCustomer = (await m.legacyModels().Customer.create({ name: 'Bina Shah', phone: '9876500000', createdBy: B.ownerId }))._id;
  });
  // A document stored BEFORE any Google account is connected.
  oldBytes = await pdf('kept on the server');
  oldFileId = (await upload(A.token, ids.aCustomer, oldBytes, { name: 'Old KYC', category: 'KYC' }))._id;
});

after(async () => {
  m.runtime?.setDriveTestHooks({});
  await new Promise((r) => server.close(r));
  await closeGoogle();
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
  for (const d of [docsDir, policyDir, tmpDir]) fs.rmSync(d, { recursive: true, force: true });
});

const SECRET = /ya29\.|1\/\/|4\/mock-|local-mock-secret|refresh_token|access_token|drv\d{6}/;

test('status: only members with storage.manage; nothing connected yet; a document is on the server', async () => {
  assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: staffA })).status, 403);
  assert.equal((await call('POST', '/v1/app/storage/google-drive/connect', { token: staffA })).status, 403);
  const r = await call('GET', '/v1/app/storage/google-drive', { token: A.token });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.available, true);
  assert.equal(r.json.data.mode, 'mock');
  assert.equal(r.json.data.account, null);
  assert.equal((await files(A.token, ids.aCustomer)).find((f) => f._id === oldFileId)!.storage, 'server');
});

test('connect: refused without the starting browser’s cookie; the link is then spent', async () => {
  const { target } = await connect(A.token, { withCookie: false });
  assert.equal(target.origin + target.pathname, 'http://localhost:3000/settings');
  assert.equal(target.searchParams.get('drive'), 'error');
  assert.equal(target.searchParams.get('reason'), 'DRIVE_OAUTH_STATE_INVALID');
  assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.account, null);
});

test('connect: consent, callback, account shown; state works once; refresh token only encrypted', async () => {
  const { target, again, start } = await connect(A.token, { replay: true });
  assert.equal(target.searchParams.get('drive'), 'connected', target.toString());
  assert.equal(again!.searchParams.get('reason'), 'DRIVE_OAUTH_STATE_INVALID', 'a state works once');
  const url = new URL(start.json.data.url);
  assert.equal(url.searchParams.get('scope'), 'openid email https://www.googleapis.com/auth/drive.file');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');

  const s = (await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data;
  assert.equal(s.account.email, 'agency.owner@example.com');
  assert.equal(s.account.status, 'connected');
  const account = await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id }).lean();
  assert.ok(account);
  assert.ok(!JSON.stringify(account).match(SECRET), 'no token on the account record');
  const cred = await m.Credential.findOne({ ownerId: `${A.tenant._id}:${account!._id}`, purpose: 'google-drive-refresh-token' }).lean();
  assert.ok(cred, 'refresh token stored in credentials');
  assert.ok(!JSON.stringify(cred).includes('1//'), 'stored encrypted');
  assert.equal(await m.storage.OAuthState.countDocuments(), 0, 'used states are removed');
  assert.ok(!JSON.stringify(s).match(SECRET));
});

test('quota: storage use read from Google and shown', async () => {
  google.quota = { limit: String(15 * 1024 ** 3), usage: String(12 * 1024 ** 3), usageInDrive: String(10 * 1024 ** 3) };
  const r = await call('POST', '/v1/app/storage/google-drive/refresh', { token: A.token });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.account.quota.limit, 15 * 1024 ** 3);
  assert.equal(r.json.data.account.quota.percentUsed, 80);
  assert.equal(r.json.data.account.warningLevel, 80);
  assert.ok(await m.AuditLog.exists({ action: 'storage.quota_warning', 'metadata.tenantId': A.tenant._id.toString() }));
  google.quota = { limit: String(15 * 1024 ** 3), usage: String(1024 ** 3), usageInDrive: String(512 * 1024 ** 2) };
});

test('upload: kept on the server, copied by the job into the customer’s folder, verified, served through Insuraa', async () => {
  const bytes = await pdf('kyc in drive');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'PAN card', category: 'KYC' });
  assert.equal(f.storage, 'copying');
  // Before the copy: opens from the server.
  assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes);
  const report = await syncNow(A);
  assert.equal(report.copied, 1, JSON.stringify(report));
  assert.equal((await files(A.token, ids.aCustomer)).find((x) => x._id === f._id)!.storage, 'drive');
  const row = await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(f._id).lean());
  assert.equal(row!.location!.provider, 'google_drive');
  assert.equal(row!.driveSync, undefined);
  assert.equal(await m.vault.getVaultStore().open(row!.storageKey), null, 'server copy removed after the verified copy');
  const r = await content(A.token, ids.aCustomer, f._id);
  assert.equal(r.status, 200);
  assert.deepEqual(r.bytes, bytes, 'same bytes, streamed by Insuraa (no Drive link)');
  assert.ok(!r.headers.get('location'));
  const folders = google.folders().map((x) => x.name);
  assert.deepEqual(folders.slice(0, 4), ['Insuraa', 'Customers', `${(await inTenant(A.tenant._id, () => m.legacyModels().Customer.findById(ids.aCustomer).lean()))!.code} - Asha Rao`, 'KYC & Identity']);
  const stored = google.files.get(row!.location!.fileId!)!;
  assert.deepEqual(stored.appProperties, { insuraaTenant: A.tenant._id.toString(), insuraaDoc: f._id, insuraaKind: 'agency_customer_file' });
  assert.ok(!google.requests.some((q) => /permissions/.test(q.path) || /webViewLink|webContentLink/.test(q.query.fields ?? '')), 'never a sharing call');
  assert.ok(await m.AuditLog.exists({ action: 'document.stored_in_drive', 'metadata.documentId': f._id }));
});

test('existing server documents: moved to Drive in the background once nothing else waits; same bytes; server copy freed', async () => {
  const before = await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(oldFileId).lean());
  assert.equal(before!.location, undefined, 'stored on the server before Drive was connected');
  assert.ok((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.documents.onServer >= 1);
  const report = await syncNow(A);
  assert.ok((report.queuedExisting ?? 0) >= 1, JSON.stringify(report));
  assert.ok(report.copied >= 1, JSON.stringify(report));
  const row = await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(oldFileId).lean());
  assert.equal(row!.location!.provider, 'google_drive');
  assert.equal(await m.vault.getVaultStore().open(row!.storageKey), null, 'server copy removed: the server is freed');
  assert.deepEqual((await content(A.token, ids.aCustomer, oldFileId)).bytes, oldBytes, 'still opens, same bytes');
  assert.equal((await files(A.token, ids.aCustomer)).find((x) => x._id === oldFileId)!.storage, 'drive');
  assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.documents.onServer, 0);
});

test('moving existing documents waits while Drive is full, and can be switched off', async () => {
  const f = await upload(A.token, ids.aCustomer, await pdf('kept while full'), { name: 'Kept while full', category: 'Other' });
  // Uploaded as if Drive had been disconnected: on the server, not queued.
  await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.updateOne({ _id: f._id }, { $unset: { driveSync: 1 } }));
  const account = await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id, active: true });
  account!.lastError = { code: 'DRIVE_STORAGE_FULL', at: new Date() } as any;
  await account!.save();
  assert.equal((await syncNow(A)).queuedExisting, 0, 'never fills a full Drive further');
  account!.lastError = null;
  await account!.save();
  const { env } = await import('../../src/config/env.js');
  (env as any).GOOGLE_DRIVE_MOVE_EXISTING = false;
  try {
    assert.equal((await syncNow(A)).queuedExisting, 0, 'switched off');
  } finally {
    (env as any).GOOGLE_DRIVE_MOVE_EXISTING = true;
  }
  assert.equal((await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(f._id).lean()))!.location, undefined);
  const r = await syncNow(A);
  assert.equal(r.queuedExisting, 1);
  assert.equal((await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(f._id).lean()))!.location!.provider, 'google_drive');
});

test('folders: claims, receipts and policy PDFs go to their sections; folders are made once', async () => {
  await upload(A.token, ids.aCustomer, await pdf('claim'), { name: 'Claim form', category: 'Claim' });
  await upload(A.token, ids.aCustomer, await pdf('receipt'), { name: 'Receipt', category: 'Receipt' });
  await upload(A.token, ids.aCustomer, await pdf('kyc 2'), { name: 'Aadhaar', category: 'KYC' });
  // A policy PDF queued like policy.service create() does (the AI reading needs OpenAI, not under test here).
  const bytes = await pdf('policy schedule');
  const tmp = path.join(tmpDir, 'policy.pdf');
  fs.writeFileSync(tmp, bytes);
  const documentId = await m.policyDocs.getDocumentStore().saveCopy(A.tenant._id.toString(), tmp);
  await inTenant(A.tenant._id, async () => {
    const driveSync = await m.docs.queueForDrive('policy_document');
    assert.ok(driveSync);
    await m.legacyModels().Policy.updateOne({ _id: ids.aPolicy }, { $push: { documents: { documentId, fileName: 'Schedule.pdf', sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), pages: 1, uploadedAt: new Date(), uploadedBy: A.ownerId, driveSync } } });
  });
  const report = await syncNow(A);
  assert.equal(report.copied, 4, JSON.stringify(report));
  const names = google.folders().map((x) => x.name);
  for (const n of ['Claims', 'Payments & Receipts', 'Policies', 'POL-A-001']) assert.ok(names.includes(n), n);
  assert.equal(names.filter((n) => n === 'KYC & Identity').length, 1, 'no duplicate folder');
  assert.equal(names.filter((n) => n === 'Insuraa').length, 1);
  const r = await call('GET', `/v1/app/policies/${ids.aPolicy}/documents/${documentId}`, { token: A.token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.bytes, bytes);
  assert.equal(await m.policyDocs.getDocumentStore().open(A.tenant._id.toString(), documentId), null, 'server copy removed');
});

test('commission payment proof: attached through the API, copied to Agency/Commission Payments, opened through Insuraa', async () => {
  const paymentId = await inTenant(A.tenant._id, async () => (await m.legacyModels().CommissionPayment.create({ direction: 'incoming', reference: 'PAY-T-1', idempotencyKey: crypto.randomUUID(), insurerName: 'Star', amountPaise: 100_000, paymentDate: new Date(), mode: 'NEFT', createdBy: A.ownerId }))._id);
  const bytes = await pdf('commission proof');
  const f = new FormData();
  f.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), 'proof.pdf');
  const r = await call('POST', `/v1/app/commissions/payments/${paymentId}/attachment`, { token: A.token, form: f });
  assert.equal(r.status, 200, r.text);
  const report = await syncNow(A);
  assert.equal(report.copied, 1, JSON.stringify(report));
  const names = google.folders().map((x) => x.name);
  assert.ok(names.includes('Agency') && names.includes('Commission Payments'));
  const got = await call('GET', `/v1/app/commissions/payments/${paymentId}/attachment`, { token: A.token });
  assert.equal(got.status, 200, got.text);
  assert.deepEqual(got.bytes, bytes);
  const row = await inTenant(A.tenant._id, () => m.legacyModels().CommissionPayment.findById(paymentId).lean());
  assert.equal(row!.attachment!.location!.provider, 'google_drive');
});

test('isolation: agency B sees none of A’s Drive, cannot reach A’s documents, cannot take A’s Google account', async () => {
  const s = (await call('GET', '/v1/app/storage/google-drive', { token: B.token })).json.data;
  assert.equal(s.account, null);
  assert.equal(s.documents.inDrive, 0);
  const aFile = (await files(A.token, ids.aCustomer)).find((x) => x.storage === 'drive' && x.source === 'file')!;
  const cross = await content(B.token, ids.aCustomer, aFile._id);
  assert.ok(cross.status === 404 || cross.status === 400, `B reaching A's document: ${cross.status}`);
  assert.ok(!cross.bytes.includes(Buffer.from('%PDF')));
  // B tries to connect the same Google account: refused, A keeps working.
  const { target } = await connect(B.token);
  assert.equal(target.searchParams.get('reason'), 'DRIVE_ACCOUNT_IN_USE');
  assert.equal(await m.storage.StorageAccount.countDocuments({ tenantId: B.tenant._id }), 0);
  // A record of B made to point at A's account and file (tampering) is refused.
  const aRow = await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(aFile._id).lean());
  const bFile = await upload(B.token, ids.bCustomer, await pdf('b file'), { name: 'B doc', category: 'KYC' });
  assert.equal(bFile.storage, 'server', 'B has no account: stays on the server');
  await inTenant(B.tenant._id, () => m.legacyModels().CustomerFile.updateOne({ _id: bFile._id }, { $set: { location: aRow!.location } }));
  assert.equal((await content(B.token, ids.bCustomer, bFile._id)).status, 404);
  assert.deepEqual((await content(A.token, ids.aCustomer, aFile._id)).status, 200);
});

test('one account per agency: a second Google account is refused while one is connected', async () => {
  const before = { ...google.grant };
  Object.assign(google.grant, { sub: '200000000000', email: 'second.account@example.com' });
  const { target } = await connect(A.token);
  assert.equal(target.searchParams.get('reason'), 'DRIVE_ONE_ACCOUNT_ONLY');
  Object.assign(google.grant, before);
  assert.equal(await m.storage.StorageAccount.countDocuments({ tenantId: A.tenant._id, active: true }), 1);
  assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.account.email, 'agency.owner@example.com');
});

test('checksum mismatch: the bad copy is trashed and the next attempt uploads again', async () => {
  const bytes = await pdf('checksum');
  // KYC & Identity exists already, so the corrupted create is the file itself (not a new folder).
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Checksum', category: 'KYC' });
  google.corruptNextUpload = true;
  const first = await syncNow(A);
  assert.equal(first.retried, 1, JSON.stringify(first));
  assert.equal((await files(A.token, ids.aCustomer)).find((x) => x._id === f._id)!.storage, 'copying');
  assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes, 'still opens from the server');
  const second = await syncNow(A, new Date(Date.now() + 10 * 60_000));
  assert.equal(second.copied, 1);
  assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes);
  assert.ok([...google.files.values()].some((x) => x.trashed && x.name === 'Checksum.pdf'), 'corrupt copy in the trash');
});

test('storage full: documents wait on the server, the admin is told, no other account is used', async () => {
  const bytes = await pdf('full');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Full', category: 'Other' });
  google.quota = { limit: '1000', usage: '1000', usageInDrive: '900' };
  google.fail(/^POST \/upload\/drive\/v3\/files$/, 403, { body: { error: { code: 403, errors: [{ reason: 'storageQuotaExceeded' }] } } });
  const report = await syncNow(A);
  assert.equal(report.stopped, 'DRIVE_STORAGE_FULL');
  const s = (await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data;
  assert.equal(s.account.storageFull, true);
  assert.equal(s.documents.waiting >= 1, true);
  assert.equal((await files(A.token, ids.aCustomer)).find((x) => x._id === f._id)!.storage, 'copying');
  assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes, 'opens from the server');
  assert.equal(await m.storage.StorageAccount.countDocuments({ tenantId: A.tenant._id }), 1, 'no other account');
  // Room again (the agency bought storage): copied an hour later, warning cleared.
  google.quota = { limit: String(15 * 1024 ** 3), usage: '1000', usageInDrive: '900' };
  // Before "Check storage" the copy waits for the hourly retry.
  assert.equal((await syncNow(A)).copied, 0);
  // The admin clicks "Check storage": there is room, so the waiting copy goes on now, not an hour later.
  await call('POST', '/v1/app/storage/google-drive/refresh', { token: A.token });
  assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.account.storageFull, false);
  assert.equal((await syncNow(A)).copied, 1);
});

test('revoked access: needs reconnecting; Drive documents refuse clearly; reconnecting the same account brings them back', async () => {
  const pending = await upload(A.token, ids.aCustomer, await pdf('after revoke'), { name: 'Pending', category: 'Other' });
  google.revokeAll();
  const report = await syncNow(A);
  assert.equal(report.stopped, 'DRIVE_ACCESS_REVOKED');
  const s = (await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data;
  assert.equal(s.account.status, 'needs_reconnect');
  const inDrive = (await files(A.token, ids.aCustomer)).find((x) => x.storage === 'drive' && x.source === 'file')!;
  const refused = await content(A.token, ids.aCustomer, inDrive._id);
  assert.equal(refused.status, 409);
  assert.match(refused.json.message, /not connected/);
  assert.deepEqual((await content(A.token, ids.aCustomer, pending._id)).status, 200, 'waiting document opens from the server');
  const accountBefore = await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id }).lean();
  const { target } = await connect(A.token);
  assert.equal(target.searchParams.get('drive'), 'connected');
  const accountAfter = await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id, active: true }).lean();
  assert.equal(accountAfter!._id.toString(), accountBefore!._id.toString(), 'same account record');
  assert.equal((await content(A.token, ids.aCustomer, inDrive._id)).status, 200);
  assert.equal((await syncNow(A)).copied, 1, 'the waiting copy continues');
});

test('delete: a Drive document goes to the agency’s Drive trash after the retention period', async () => {
  const f = await upload(A.token, ids.aCustomer, await pdf('to delete'), { name: 'Delete me', category: 'Other' });
  await syncNow(A);
  const row = await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(f._id).lean());
  assert.equal((await call('DELETE', `/v1/app/customers/${ids.aCustomer}/files/${f._id}`, { token: A.token })).status, 200);
  await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.updateOne({ _id: f._id }, { $set: { purgeAfter: new Date(Date.now() - 1000) } }));
  await m.vaultJob.purgeDeletedDocuments();
  assert.equal(google.files.get(row!.location!.fileId!)!.trashed, true);
  assert.ok(google.files.has(row!.location!.fileId!), 'never permanently deleted');
  const purged = await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(f._id).lean());
  assert.ok(purged!.purgedAt);
});

test('disconnect: token revoked and deleted, copies not made are cancelled, new uploads stay on the server; reconnect restores access', async () => {
  const waiting = await upload(A.token, ids.aCustomer, await pdf('waiting'), { name: 'Waiting', category: 'Other' });
  const account = await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id, active: true }).lean();
  const r = await call('POST', '/v1/app/storage/google-drive/disconnect', { token: A.token });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.account, null);
  assert.equal(await m.Credential.countDocuments({ ownerId: `${A.tenant._id}:${account!._id}` }), 0, 'refresh token deleted');
  assert.ok(google.requests.some((q) => q.path === '/revoke'), 'revoked at Google');
  const list = await files(A.token, ids.aCustomer);
  assert.equal(list.find((x) => x._id === waiting._id)!.storage, 'server', 'cancelled copy: stays on the server');
  assert.deepEqual((await content(A.token, ids.aCustomer, waiting._id)).status, 200);
  const inDrive = list.find((x) => x.storage === 'drive' && x.source === 'file')!;
  assert.equal((await content(A.token, ids.aCustomer, inDrive._id)).json.code, 'DRIVE_ACCOUNT_NOT_CONNECTED');
  assert.equal((await upload(A.token, ids.aCustomer, await pdf('after'), { name: 'After', category: 'Other' })).storage, 'server');
  const { target } = await connect(A.token);
  assert.equal(target.searchParams.get('drive'), 'connected');
  assert.equal((await content(A.token, ids.aCustomer, inDrive._id)).status, 200, 'same Google account: documents open again');
});

test('customer vault: never a Drive target', async () => {
  assert.deepEqual(m.docs.SYNC_TARGETS.map((t) => t.kind).sort(), ['agency_customer_file', 'commission_attachment', 'policy_document']);
  await inTenant(A.tenant._id, async () => assert.equal(await m.docs.queueForDrive('customer_vault'), undefined));
});

test('gate off: connecting is refused, nothing is queued or copied, Drive documents say they cannot be opened', async () => {
  m.runtime.setDriveTestHooks({ ...hooks, gate: new m.DriveGate({ mode: 'off', complianceApproved: false }) });
  try {
    const s = (await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data;
    assert.equal(s.available, false);
    assert.equal(s.blockedReason, 'DRIVE_DISABLED');
    const c = await call('POST', '/v1/app/storage/google-drive/connect', { token: A.token });
    assert.equal(c.status, 503);
    assert.equal(c.json.code, 'DRIVE_DISABLED');
    const before = google.requests.length;
    const f = await upload(A.token, ids.aCustomer, await pdf('gate off'), { name: 'Gate off', category: 'Other' });
    assert.equal(f.storage, 'server');
    assert.equal((await syncNow(A)).stopped, 'DRIVE_DISABLED');
    const inDrive = (await files(A.token, ids.aCustomer)).find((x) => x.storage === 'drive' && x.source === 'file')!;
    const r = await content(A.token, ids.aCustomer, inDrive._id);
    assert.equal(r.status, 503);
    assert.equal(google.requests.length, before, 'no call to Google at all');
  } finally {
    m.runtime.setDriveTestHooks(hooks);
  }
});

test('live mode: allowed only with the approval recorded in the environment', () => {
  const gate = new m.DriveGate({ mode: 'live', complianceApproved: false, approvalReference: 'TEST-REF' });
  assert.equal(gate.callsAllowed, false);
  assert.throws(() => gate.assertCallsAllowed(), (e: any) => e.code === 'DRIVE_COMPLIANCE_PENDING');
  const on = new m.DriveGate({ mode: 'live', complianceApproved: true, approvalReference: 'TEST-REF' });
  assert.equal(on.callsAllowed, true);
  assert.doesNotThrow(() => on.assertCallsAllowed());
});

// ---------------------------------------------------------------- failure scenarios (Final Completion Phase)

/** A document of agency A as stored now (its copy state and location). */
const rowOfA = (id: string) => inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.findById(id).lean()) as Promise<any>;
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

test('expired access token: refreshed once with the refresh token and the copy goes on', async () => {
  const f = await upload(A.token, ids.aCustomer, await pdf('expired token'), { name: 'Expired token', category: 'Other' });
  google.expireAccessTokens();
  const tokenCalls = () => google.requests.filter((q) => q.method === 'POST' && q.path === '/token').length;
  const before = tokenCalls();
  const r = await syncNow(A);
  assert.equal(r.copied, 1, JSON.stringify(r));
  assert.ok(tokenCalls() > before, 'a new access token was obtained');
  assert.equal((await rowOfA(f._id)).location.provider, 'google_drive');
  assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.account.status, 'connected');
});

test('refresh token: Google sign-in down (5xx) is temporary: retried later, account stays connected, nothing lost', async () => {
  const bytes = await pdf('token server down');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Token down', category: 'Other' });
  google.expireAccessTokens();
  m.runtime.forgetAccessTokens(A.tenant._id.toString(), (await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id, active: true }).lean())!._id.toString());
  google.fail(/^POST \/token$/, 503, { times: 50 });
  try {
    const r = await syncNow(A);
    assert.equal(r.copied, 0);
    assert.equal(r.stopped, null, 'not treated as revoked');
    const row = await rowOfA(f._id);
    assert.equal(row.driveSync.state, 'pending');
    assert.equal(row.driveSync.lastError, 'DRIVE_UNAVAILABLE');
    assert.equal(row.driveSync.attempts, 1);
    assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.account.status, 'connected');
    assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes, 'opens from the server meanwhile');
  } finally {
    google.clearFaults();
  }
  assert.equal((await syncNow(A, later(5))).copied, 1);
  assert.equal((await rowOfA(f._id)).location.provider, 'google_drive');
});

test('network interruption: no answer from Google; the document stays on the server and is copied on the next run', async () => {
  const bytes = await pdf('network down');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Network down', category: 'Other' });
  const filesBefore = google.files.size;
  m.runtime.setDriveTestHooks({ ...hooks, fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
  try {
    const r = await syncNow(A);
    assert.equal(r.copied, 0);
    const row = await rowOfA(f._id);
    assert.equal(row.driveSync.state, 'pending');
    assert.match(row.driveSync.lastError, /^DRIVE_(NETWORK|UNAVAILABLE)$/);
    assert.equal((await files(A.token, ids.aCustomer)).find((x) => x._id === f._id)!.storage, 'copying');
    assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes);
  } finally {
    m.runtime.setDriveTestHooks(hooks);
  }
  assert.equal(google.files.size, filesBefore, 'nothing reached Google');
  assert.equal((await syncNow(A, later(5))).copied, 1);
});

test('duplicate upload: Google stored the file but the answer was lost; the next run finds it (reserved id), never a second copy', async () => {
  const bytes = await pdf('lost answer');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Lost answer', category: 'Other' });
  // Every attempt in this run reaches Google and is stored, but each answer is lost (503).
  google.fail(/^POST \/upload\/drive\/v3\/files$/, 503, { times: 10, afterEffect: true });
  try {
    const r = await syncNow(A);
    assert.equal(r.copied, 0, JSON.stringify(r));
  } finally {
    google.clearFaults();
  }
  const reserved = (await rowOfA(f._id)).driveSync.fileId;
  assert.ok(reserved, 'the reserved Drive id is kept for the next attempt');
  assert.equal([...google.files.values()].filter((x) => x.name === 'Lost answer.pdf').length, 1, 'stored once despite the retries');
  assert.equal((await syncNow(A, later(5))).copied, 1);
  const row = await rowOfA(f._id);
  assert.equal(row.location.fileId, reserved, 'the existing file is used');
  assert.equal([...google.files.values()].filter((x) => x.name === 'Lost answer.pdf').length, 1, 'still exactly one copy');
  assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes);
});

test('worker or server restart mid-copy: a held document is left alone until its lease ends, then copied once', async () => {
  const bytes = await pdf('restart');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Restart', category: 'Other' });
  // A run that crashed after claiming the document and reserving its id (server stopped mid-upload).
  const account = (await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id, active: true }).lean())!;
  const fileId: string = await inTenant(A.tenant._id, () => m.runtime.driveProvider().reserveId(m.runtime.accountRef(account)));
  await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.updateOne({ _id: f._id }, { $set: { 'driveSync.state': 'uploading', 'driveSync.leaseUntil': later(10), 'driveSync.fileId': fileId } }));
  assert.equal((await syncNow(A)).copied, 0, 'another run holds it');
  assert.equal((await files(A.token, ids.aCustomer)).find((x) => x._id === f._id)!.storage, 'copying');
  assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes, 'still opens from the server');
  assert.equal((await syncNow(A, later(11))).copied, 1, 'taken again after the lease');
  const row = await rowOfA(f._id);
  assert.equal(row.location.fileId, fileId);
  assert.equal(row.driveSync, undefined);
  await syncNow(A, later(30));
  assert.equal((await rowOfA(f._id)).location.fileId, fileId, 'never copied twice');
  assert.equal([...google.files.values()].filter((x) => x.name === 'Restart.pdf' && !x.trashed).length, 1);
});

test('failed jobs: after the last attempt the document is marked failed (kept on the server); "Try failed copies again" copies it', async () => {
  const bytes = await pdf('always failing');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Always failing', category: 'Other' });
  google.fail(/^POST \/upload\/drive\/v3\/files$/, 400, { body: { error: { code: 400, errors: [{ reason: 'badRequest' }] } }, times: 1000 });
  try {
    for (let i = 0; i < m.sync.MAX_ATTEMPTS; i++) await syncNow(A, later(i * 7 * 60));
    const row = await rowOfA(f._id);
    assert.equal(row.driveSync.state, 'failed');
    assert.equal(row.driveSync.attempts, m.sync.MAX_ATTEMPTS);
    assert.equal((await syncNow(A, later(100 * 60))).copied, 0, 'a failed copy is not tried again on its own');
    assert.equal((await files(A.token, ids.aCustomer)).find((x) => x._id === f._id)!.storage, 'copy_failed');
    assert.ok((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.documents.failed >= 1);
    assert.deepEqual((await content(A.token, ids.aCustomer, f._id)).bytes, bytes, 'opens from the server');
  } finally {
    google.clearFaults();
  }
  assert.equal((await call('POST', '/v1/app/storage/google-drive/retry', { token: staffA })).status, 403, 'staff cannot retry');
  const retry = await call('POST', '/v1/app/storage/google-drive/retry', { token: A.token });
  assert.equal(retry.status, 200, retry.text);
  assert.equal((await syncNow(A)).copied >= 1, true);
  assert.equal((await rowOfA(f._id)).location.provider, 'google_drive');
  assert.ok((await m.AuditLog.find({ action: 'document.upload_failed' }).lean()).length >= 1);
});

test('local checksum mismatch: a document changed on the server disk is never copied to Drive', async () => {
  const f = await upload(A.token, ids.aCustomer, await pdf('tampered'), { name: 'Tampered', category: 'Other' });
  const row = await rowOfA(f._id);
  const filesBefore = google.files.size;
  await inTenant(A.tenant._id, () => m.legacyModels().CustomerFile.updateOne({ _id: f._id }, { $set: { sha256: 'f'.repeat(64) } }));
  await syncNow(A);
  const after = await rowOfA(f._id);
  assert.equal(after.driveSync.lastError, 'LOCAL_CHECKSUM_MISMATCH');
  assert.equal(after.location?.provider ?? 'server', row.location?.provider ?? 'server');
  assert.equal(google.files.size, filesBefore, 'nothing uploaded');
});

test('audit: Drive events recorded with ids only, never tokens, codes or Drive ids', async () => {
  const logs = await m.AuditLog.find({ action: /^(storage|document)\./ }).lean();
  const actions = new Set(logs.map((l) => l.action));
  for (const a of ['storage.account_connect_started', 'storage.account_connected', 'storage.account_connect_refused', 'storage.account_disconnected', 'storage.account_revoked', 'document.stored_in_drive', 'document.trashed_in_drive', 'document.download_failed']) assert.ok(actions.has(a), a);
  assert.ok(!JSON.stringify(logs).match(SECRET));
});

// ---------------------------------------------------------------- fast delivery (documentDelivery.ts, documentCache.ts, driveChanges.ts)

/** A request with extra headers (validators, ranges, HEAD). */
const raw = async (method: string, p: string, token: string, headers: Record<string, string> = {}) => {
  const tid = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid;
  const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'X-Tenant-Id': tid, ...headers } });
  return { status: r.status, headers: r.headers, bytes: Buffer.from(await r.arrayBuffer()) };
};
const mediaCalls = () => google.requests.filter((q) => q.query.alt === 'media').length;
const driveCalls = () => google.requests.filter((q) => q.path.startsWith('/drive/')).length;

test('delivery: ETag and 304 without reading Drive; Range 206 / 416; HEAD; same tag on the server and in Drive', async () => {
  const bytes = await pdf('delivery checks');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Delivery', category: 'Other' });
  const url = `/v1/app/customers/${ids.aCustomer}/files/${f._id}/content`;
  const onServer = await raw('GET', url, A.token);
  const tag = onServer.headers.get('etag')!;
  assert.match(tag, /^"[A-Za-z0-9_-]{32}"$/);
  assert.equal(onServer.headers.get('accept-ranges'), 'bytes');
  assert.equal(onServer.headers.get('cache-control'), 'private, no-store', 'never kept by a shared or disk cache');
  assert.equal(onServer.headers.get('content-length'), String(bytes.length));
  assert.equal((await raw('GET', url, A.token, { 'If-None-Match': tag })).status, 304);
  assert.equal((await syncNow(A)).copied >= 1, true);
  assert.equal((await rowOfA(f._id)).location.provider, 'google_drive');

  const before = driveCalls();
  const notModified = await raw('GET', url, A.token, { 'If-None-Match': tag });
  assert.equal(notModified.status, 304, 'same bytes, same tag after the move to Drive');
  assert.equal(notModified.bytes.length, 0);
  assert.equal(driveCalls(), before, 'a 304 reads nothing from Google');

  const part = await raw('GET', url, A.token, { Range: 'bytes=0-9' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-9/${bytes.length}`);
  assert.deepEqual(part.bytes, bytes.subarray(0, 10));
  const tail = await raw('GET', url, A.token, { Range: 'bytes=-5' });
  assert.deepEqual(tail.bytes, bytes.subarray(bytes.length - 5));
  const stale = await raw('GET', url, A.token, { Range: 'bytes=0-9', 'If-Range': '"not-the-tag"' });
  assert.equal(stale.status, 200, 'If-Range not matching: the whole document');
  assert.deepEqual(stale.bytes, bytes);
  const outside = await raw('GET', url, A.token, { Range: `bytes=${bytes.length}-` });
  assert.equal(outside.status, 416);
  assert.equal(outside.headers.get('content-range'), `bytes */${bytes.length}`);
  const head = await raw('HEAD', url, A.token);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('etag'), tag);

  // Another agency gets nothing, not even "not modified", with the right tag.
  assert.equal((await raw('GET', url, B.token, { 'If-None-Match': tag })).status, 404);

  // Policy PDFs and commission proofs answer the same way.
  const policy = await inTenant(A.tenant._id, () => m.legacyModels().Policy.findById(ids.aPolicy).lean());
  const pdoc = policy!.documents!.find((d: any) => d.location?.provider === 'google_drive')!;
  const purl = `/v1/app/policies/${ids.aPolicy}/documents/${pdoc.documentId}`;
  const p1 = await raw('GET', purl, A.token);
  assert.equal(p1.status, 200);
  assert.equal((await raw('GET', purl, A.token, { 'If-None-Match': p1.headers.get('etag')! })).status, 304);
  assert.equal((await raw('GET', purl, A.token, { Range: 'bytes=0-4' })).bytes.toString(), '%PDF-');
});

test('delivery: a Drive document opened again is served from memory; not when the account is not connected', async () => {
  const bytes = await pdf('cached twice');
  const f = await upload(A.token, ids.aCustomer, bytes, { name: 'Cached', category: 'Other' });
  await syncNow(A);
  const url = `/v1/app/customers/${ids.aCustomer}/files/${f._id}/content`;
  const m0 = mediaCalls();
  assert.deepEqual((await raw('GET', url, A.token)).bytes, bytes);
  assert.equal(mediaCalls(), m0 + 1);
  const all = await Promise.all(Array.from({ length: 5 }, () => raw('GET', url, A.token)));
  for (const r of all) assert.deepEqual(r.bytes, bytes);
  assert.equal(mediaCalls(), m0 + 1, 'opened again (5 at once): no new download');

  const account = (await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id, active: true }).lean())!;
  await m.storage.StorageAccount.updateOne({ _id: account._id }, { $set: { status: 'needs_reconnect' } });
  try {
    const r = await raw('GET', url, A.token);
    assert.equal(r.status, 409, 'kept in memory, but the account must be connected to open it');
  } finally {
    await m.storage.StorageAccount.updateOne({ _id: account._id }, { $set: { status: 'connected' } });
  }
  // Disconnect / revoke forget the account's kept documents (forgetAccessTokens).
  m.runtime.forgetAccessTokens(A.tenant._id.toString(), account._id.toString());
  assert.equal(m.runtime.driveCaches().content.stats().entries, 0, 'only agency A has an account here: nothing kept');
  assert.deepEqual((await raw('GET', url, A.token)).bytes, bytes);
  assert.equal(mediaCalls(), m0 + 2, 'read from Google again after the account was forgotten');
});

test('change feed: documents trashed, deleted or changed in Drive are marked; restored ones unmarked; the rest untouched', async () => {
  const { pollDriveChanges, changesDue } = await import('../../src/modules/platform/storage/driveChanges.js');
  const accountNow = async () => (await m.storage.StorageAccount.findOne({ tenantId: A.tenant._id, active: true }).lean())!;
  const poll = async () => inTenant(A.tenant._id, async () => pollDriveChanges((await accountNow()) as any, new Date()));
  await m.storage.StorageAccount.updateOne({ _id: (await accountNow())._id }, { $set: { changes: null } });
  assert.equal(changesDue(await accountNow(), new Date()), true);
  const started = await poll();
  assert.equal(started.started, true, 'the first run only records the position');
  assert.match((await accountNow()).changes!.token!, /^[A-Za-z0-9_-]+$/);
  assert.equal(changesDue(await accountNow(), new Date()), false, 'not again within the interval');

  const make = async (name: string) => {
    const b = await pdf(name);
    const f = await upload(A.token, ids.aCustomer, b, { name, category: 'Other' });
    await syncNow(A);
    return { f, b, fileId: (await rowOfA(f._id)).location.fileId as string };
  };
  const trashed = await make('Trashed outside');
  const deleted = await make('Deleted outside');
  const changed = await make('Changed outside');
  const untouched = await make('Untouched');
  const own = await poll();
  assert.equal(own.error, null);
  assert.equal(own.marked, 0, 'Insuraa’s own uploads: same checksum, nothing marked');
  assert.ok(own.changes >= 4);

  const url = (id: string) => `/v1/app/customers/${ids.aCustomer}/files/${id}/content`;
  assert.equal((await raw('GET', url(trashed.f._id), A.token)).status, 200, 'opened (and kept) before the trash');
  google.trashExternally(trashed.fileId);
  google.deleteExternally(deleted.fileId);
  google.changeContentExternally(changed.fileId, await pdf('someone else’s version'));
  const policy = await inTenant(A.tenant._id, () => m.legacyModels().Policy.findById(ids.aPolicy).lean());
  const pdoc = policy!.documents!.find((d: any) => d.location?.provider === 'google_drive')!;
  google.trashExternally(pdoc.location!.fileId!);
  const r = await poll();
  assert.equal(r.error, null);
  assert.equal(r.marked, 4, JSON.stringify(r));

  const list = await files(A.token, ids.aCustomer);
  const badge = (id: string) => list.find((x) => x._id === id)!.storage;
  assert.equal(badge(trashed.f._id), 'drive_missing');
  assert.equal(badge(deleted.f._id), 'drive_missing');
  assert.equal(badge(changed.f._id), 'drive_missing');
  assert.equal(badge(untouched.f._id), 'drive');
  assert.equal((await rowOfA(trashed.f._id)).location.missingReason, 'trashed');
  assert.equal((await rowOfA(deleted.f._id)).location.missingReason, 'deleted');
  assert.equal((await rowOfA(changed.f._id)).location.missingReason, 'changed');
  const pAfter = await inTenant(A.tenant._id, () => m.legacyModels().Policy.findById(ids.aPolicy).lean());
  const pMarked = pAfter!.documents!.find((d: any) => d.documentId === pdoc.documentId)!;
  assert.equal(pMarked.location!.missingReason, 'trashed', 'policy PDFs too');
  assert.ok(pAfter!.documents!.filter((d: any) => d.documentId !== pdoc.documentId).every((d: any) => !d.location?.missingSince), 'other PDFs of the policy untouched');
  assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.documents.missing, 4);
  assert.equal((await raw('GET', url(trashed.f._id), A.token)).status, 404, 'the kept copy was dropped: the trash is seen at once');
  assert.equal((await raw('GET', url(untouched.f._id), A.token)).status, 200);

  google.untrashExternally(trashed.fileId);
  google.untrashExternally(pdoc.location!.fileId!);
  const back = await poll();
  assert.equal(back.restored, 2);
  assert.equal((await files(A.token, ids.aCustomer)).find((x) => x._id === trashed.f._id)!.storage, 'drive');
  assert.deepEqual((await raw('GET', url(trashed.f._id), A.token)).bytes, trashed.b);
  assert.equal((await call('GET', '/v1/app/storage/google-drive', { token: A.token })).json.data.documents.missing, 2);

  // A position Google refuses: forgotten, and the next run starts again from now.
  await m.storage.StorageAccount.updateOne({ _id: (await accountNow())._id }, { $set: { 'changes.token': '999999' } });
  const bad = await poll();
  assert.ok(bad.error);
  assert.equal((await accountNow()).changes!.token, null);
  assert.equal((await poll()).started, true);
  assert.ok(!JSON.stringify(await m.AuditLog.find({}).lean()).match(SECRET));
});
