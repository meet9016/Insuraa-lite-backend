/**
 * Google Drive storage scaffold (src/modules/platform/storage): compliance gate, no sharing, OAuth
 * (PKCE, single-use state, drive.file only), token handling, retries, checksum verification, tenant
 * isolation, the customer vault never going to Drive, existing documents staying local, schemas,
 * audit entries and environment rules.
 * Everything runs against tests/support/mockGoogleDrive.ts (an in-process fake `fetch`): no network,
 * no real Google, no real customer data.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { MOCK_BASE, MOCK_CLIENT_ID, MockGoogleDrive } from '../support/mockGoogleDrive.js';
import { DriveGate, LIVE_DRIVE_CALLS_ENABLED_IN_CODE } from '../../src/modules/platform/storage/googleDrive/driveGate.js';
import { backoffMs, classifyDriveResponse, DriveError } from '../../src/modules/platform/storage/googleDrive/driveErrors.js';
import { assertNotSharing, gatedFetch } from '../../src/modules/platform/storage/googleDrive/driveHttp.js';
import { DRIVE_FILE_SCOPE, finishConnect, MemoryOAuthStateStore, RefreshingTokenSource, sha256Hex, startConnect, STATE_TTL_MS } from '../../src/modules/platform/storage/googleDrive/driveOAuth.js';
import { DriveClient, MULTIPART_LIMIT } from '../../src/modules/platform/storage/googleDrive/driveClient.js';
import { DriveAccountRef, folderName, GoogleDriveProvider, MemoryFolderStore, quotaWarningLevel } from '../../src/modules/platform/storage/googleDrive/driveProvider.js';
import { driveTokenContext } from '../../src/modules/platform/storage/googleDrive/driveTokens.js';
import { storageAccountSchema, storageFolderSchema } from '../../src/modules/platform/storage/googleDrive/storageSchemas.js';
import { driveAuditEntry } from '../../src/modules/platform/storage/googleDrive/driveAudit.js';
import { isDriveEligible, locationOf, uploadTarget } from '../../src/modules/platform/storage/storageLocation.js';
import { CredentialCipher, CredentialCryptoError } from '../../src/core/crypto/credentialCipher.js';
import { sanitizeAuditMetadata } from '../../src/modules/platform/audit/auditRedaction.js';
import { parseEnv } from '../../src/config/env.schema.js';

const oid = () => new mongoose.Types.ObjectId().toString();
const TENANT_A = oid();
const TENANT_B = oid();
const CLIENT = { clientId: MOCK_CLIENT_ID, clientSecret: 'test-client-secret-value', redirectUri: 'https://api.example.test/api/v1/storage/google/callback' };
const mockGate = () => new DriveGate({ mode: 'mock', complianceApproved: false, mockBaseUrl: MOCK_BASE });
const noSleep = async () => undefined;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-drive-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const tempFile = (bytes: Buffer, name = 'f.pdf') => {
  const p = path.join(tmp, `${crypto.randomBytes(6).toString('hex')}-${name}`);
  fs.writeFileSync(p, bytes);
  return p;
};
/** Made-up content only. */
const fakePdf = (size = 2048) => Buffer.concat([Buffer.from('%PDF-1.4\n% test document, no real data\n'), crypto.randomBytes(size)]);

/** A connected account and a client for it, against a fresh fake. */
const setup = (opts: { tenantId?: string; retryEvents?: string[]; sleeps?: number[] } = {}) => {
  const google = new MockGoogleDrive();
  const refresh = google.issueRefreshToken();
  const gate = mockGate();
  const tokens = new RefreshingTokenSource({ gate, client: CLIENT, fetchImpl: google.fetch, loadRefreshToken: async () => refresh });
  const client = new DriveClient({
    gate,
    tokens,
    fetchImpl: google.fetch,
    retryBaseMs: 10,
    sleep: async (ms) => void opts.sleeps?.push(ms),
    random: () => 0.5,
    onEvent: (e) => e.kind === 'retry' && opts.retryEvents?.push(e.code ?? ''),
  });
  const account: DriveAccountRef = { _id: oid(), tenantId: opts.tenantId ?? TENANT_A, status: 'connected', rootFolderId: null };
  return { google, gate, tokens, client, account };
};

const rejectsCode = (p: Promise<unknown> | (() => unknown), code: string) =>
  assert.rejects(async () => (typeof p === 'function' ? p() : p), (e: unknown) => {
    assert.ok(e instanceof DriveError, `expected DriveError, got ${String(e)}`);
    assert.equal(e.code, code);
    return true;
  });

// ---------------------------------------------------------------- compliance gate

test('gate: off (the default) refuses every call before anything is sent', async () => {
  const google = new MockGoogleDrive();
  const gate = new DriveGate({ mode: 'off', complianceApproved: false });
  assert.equal(gate.callsAllowed, false);
  await rejectsCode(gatedFetch({ gate, fetchImpl: google.fetch, timeoutMs: 1000 }, `${MOCK_BASE}/drive/v3/about`, { method: 'GET' }), 'DRIVE_DISABLED');
  await rejectsCode(startConnect({ gate, client: CLIENT, states: new MemoryOAuthStateStore() }, { tenantId: TENANT_A, userId: oid() }), 'DRIVE_DISABLED');
  assert.equal(google.requests.length, 0);
});

test('gate: live is on in code; it calls only Google\'s fixed endpoints, and only with the approval recorded', async () => {
  assert.equal(LIVE_DRIVE_CALLS_ENABLED_IN_CODE, true, 'live Drive calls are switched on in code');
  const urls: string[] = [];
  const fakeFetch = (async (u: string | URL) => (urls.push(String(u)), new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))) as typeof fetch;
  // Without the approval recorded: refused, nothing sent.
  for (const config of [{ complianceApproved: false, approvalReference: 'REF' }, { complianceApproved: true, approvalReference: null }]) {
    const blocked = new DriveGate({ mode: 'live', ...config });
    assert.equal(blocked.callsAllowed, false);
    await rejectsCode(gatedFetch({ gate: blocked, fetchImpl: fakeFetch, timeoutMs: 1000 }, 'https://www.googleapis.com/drive/v3/about', { method: 'GET' }), 'DRIVE_COMPLIANCE_PENDING');
  }
  assert.equal(urls.length, 0, 'nothing may reach Google without the approval recorded');
  // With it: allowed, to Google's endpoints only (the fake fetch stands in for the network).
  const gate = new DriveGate({ mode: 'live', complianceApproved: true, approvalReference: 'TEST-REF', mockBaseUrl: 'http://127.0.0.1:1' });
  assert.equal(gate.callsAllowed, true);
  assert.equal(gate.endpoints().api, 'https://www.googleapis.com', 'a mock address is ignored in live mode');
  await gatedFetch({ gate, fetchImpl: fakeFetch, timeoutMs: 1000 }, 'https://www.googleapis.com/drive/v3/about', { method: 'GET' });
  assert.deepEqual(urls, ['https://www.googleapis.com/drive/v3/about']);
  await rejectsCode(gatedFetch({ gate, fetchImpl: fakeFetch, timeoutMs: 1000 }, 'https://evil.example.com/drive/v3/about', { method: 'GET' }), 'DRIVE_FORBIDDEN_OPERATION');
  assert.equal(urls.length, 1, 'other hosts are refused before sending');
});

test('gate: mock may only talk to localhost', async () => {
  assert.throws(() => new DriveGate({ mode: 'mock', complianceApproved: false, mockBaseUrl: 'https://www.googleapis.com' }), (e: DriveError) => e.code === 'DRIVE_MISCONFIGURED');
  const gate = mockGate();
  await rejectsCode(gatedFetch({ gate, fetchImpl: new MockGoogleDrive().fetch, timeoutMs: 1000 }, 'https://www.googleapis.com/drive/v3/about', { method: 'GET' }), 'DRIVE_FORBIDDEN_OPERATION');
});

// ---------------------------------------------------------------- never share

test('no sharing: permission calls, sharing links and sharing fields are refused before sending', () => {
  const refused = (fn: () => void) => assert.throws(fn, (e: DriveError) => e.code === 'DRIVE_FORBIDDEN_OPERATION');
  refused(() => assertNotSharing(`${MOCK_BASE}/drive/v3/files/abcdefghijkl/permissions`, { method: 'POST', body: JSON.stringify({ role: 'reader', type: 'anyone' }) }));
  refused(() => assertNotSharing(`${MOCK_BASE}/drive/v3/files/abcdefghijkl/permissions/123`, { method: 'DELETE' }));
  refused(() => assertNotSharing(`${MOCK_BASE}/drive/v3/files/abcdefghijkl?fields=webViewLink`, { method: 'GET' }));
  refused(() => assertNotSharing(`${MOCK_BASE}/drive/v3/files/abcdefghijkl?fields=id,webContentLink`, { method: 'GET' }));
  refused(() => assertNotSharing(`${MOCK_BASE}/drive/v3/files/abcdefghijkl`, { method: 'PATCH', body: JSON.stringify({ writersCanShare: true }) }));
  refused(() => assertNotSharing(`${MOCK_BASE}/upload/drive/v3/files`, { method: 'POST' }, JSON.stringify({ name: 'x', permissions: [{ role: 'reader', type: 'anyone' }] })));
  assert.doesNotThrow(() => assertNotSharing(`${MOCK_BASE}/upload/drive/v3/files?uploadType=multipart`, { method: 'POST' }, JSON.stringify({ name: 'x', mimeType: 'application/pdf', parents: ['p'], appProperties: { insuraaTenant: TENANT_A } })));
});

test('the Drive client has no sharing, copying, listing or permanent-delete method', () => {
  const methods = Object.getOwnPropertyNames(DriveClient.prototype).filter((m) => m !== 'constructor');
  for (const m of methods) assert.doesNotMatch(m, /permission|share|link|copy|list|delete|empty/i, `unexpected method ${m}`);
});

// ---------------------------------------------------------------- OAuth

test('OAuth start: drive.file only, PKCE S256, offline access, state stored only as a hash', async () => {
  const states = new MemoryOAuthStateStore();
  const { url } = await startConnect({ gate: mockGate(), client: CLIENT, states }, { tenantId: TENANT_A, userId: oid() });
  const q = new URL(url).searchParams;
  assert.equal(new URL(url).origin, MOCK_BASE);
  assert.deepEqual(q.get('scope')!.split(' '), ['openid', 'email', DRIVE_FILE_SCOPE]);
  assert.doesNotMatch(q.get('scope')!, /auth\/drive( |$)|drive\.readonly/);
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.match(q.get('code_challenge')!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(q.get('access_type'), 'offline');
  assert.equal(q.get('redirect_uri'), CLIENT.redirectUri);
  const state = q.get('state')!;
  assert.equal(states.size, 1);
  const stored = await states.take(sha256Hex(state));
  assert.ok(stored, 'stored under the hash of the state');
  assert.equal(stored!.tenantId, TENANT_A);
  assert.notEqual(stored!.stateHash, state, 'the raw state is never stored');
  assert.equal(crypto.createHash('sha256').update(stored!.codeVerifier).digest('base64url'), q.get('code_challenge'));
});

const connect = async (google: MockGoogleDrive, over: { now?: () => number } = {}) => {
  const states = new MemoryOAuthStateStore();
  const userId = oid();
  const gate = mockGate();
  const { url, browser } = await startConnect({ gate, client: CLIENT, states }, { tenantId: TENANT_A, userId });
  const state = new URL(url).searchParams.get('state')!;
  const finish = (s = state, code: unknown = '4/test-auth-code-0123456789', b: unknown = browser) => finishConnect({ gate, client: CLIENT, states, fetchImpl: google.fetch, ...over }, { state: s, code }, b);
  return { state, userId, finish, browser };
};

test('OAuth finish: tenant and admin come from the stored state; identity and refresh token returned', async () => {
  const google = new MockGoogleDrive();
  const { finish, userId } = await connect(google);
  const r = await finish();
  assert.equal(r.tenantId, TENANT_A);
  assert.equal(r.connectedBy, userId);
  assert.equal(r.email, 'agency.owner@example.com');
  assert.equal(r.googleUserId, '109876543210');
  assert.match(r.refreshToken, /^1\/\//);
  assert.ok(google.lastTokenRequest?.get('code_verifier'), 'the PKCE verifier is sent with the code');
});

test('OAuth finish: a state works once, and not after 10 minutes', async () => {
  const google = new MockGoogleDrive();
  const { finish } = await connect(google);
  await finish();
  await rejectsCode(finish(), 'DRIVE_OAUTH_STATE_INVALID');
  const late = await connect(google, { now: () => Date.now() + STATE_TTL_MS + 1000 });
  await rejectsCode(late.finish(), 'DRIVE_OAUTH_STATE_INVALID');
  const none = await connect(google);
  await rejectsCode(none.finish('not-a-real-state-value-xxxxxxxxxxxxxxxxxxxxxx'), 'DRIVE_OAUTH_STATE_INVALID');
});

test('OAuth finish: only in the browser that started it (cookie value); a leaked link is spent by a wrong browser', async () => {
  const google = new MockGoogleDrive();
  const a = await connect(google);
  await rejectsCode(a.finish(undefined, undefined, null), 'DRIVE_OAUTH_STATE_INVALID'); // no cookie
  await rejectsCode(a.finish(), 'DRIVE_OAUTH_STATE_INVALID'); // already consumed by the wrong browser
  const b = await connect(google);
  await rejectsCode(b.finish(undefined, undefined, 'x'.repeat(43)), 'DRIVE_OAUTH_STATE_INVALID');
  const c = await connect(google);
  assert.equal((await c.finish()).tenantId, TENANT_A);
  assert.equal(google.requests.filter((r) => r.path === '/token').length, 1, 'no code exchange for a refused browser');
});

test('OAuth finish: refused without drive.file, with a restricted scope, for another app, or an unverified email', async () => {
  const cases: [Partial<MockGoogleDrive['grant']>, RegExp][] = [
    [{ scope: 'openid email' }, /only the specific Google Drive files/],
    [{ scope: `openid email ${DRIVE_FILE_SCOPE} https://www.googleapis.com/auth/drive` }, /broader Drive access/],
    [{ aud: 'someone-else.apps.googleusercontent.com' }, /another application/],
    [{ emailVerified: false }, /not verified/],
    [{ refresh: false }, /offline access/],
  ];
  for (const [grant, message] of cases) {
    const google = new MockGoogleDrive();
    Object.assign(google.grant, grant);
    const { finish } = await connect(google);
    await assert.rejects(finish(), (e: DriveError) => {
      assert.equal(e.code, 'DRIVE_OAUTH_FAILED');
      assert.match(e.message, message);
      assert.doesNotMatch(e.message, /4\/test-auth-code|1\/\/|ya29|test-client-secret/);
      return true;
    });
  }
});

test('tokens: a revoked refresh token is DRIVE_ACCESS_REVOKED; access tokens are cached and refreshed on 401', async () => {
  const { google, client, tokens } = setup();
  await client.about();
  await client.about();
  assert.equal(google.requests.filter((r) => r.path === '/token').length, 1, 'access token reused');
  google.expireAccessTokens();
  await client.about();
  assert.equal(google.requests.filter((r) => r.path === '/token').length, 2, 'refreshed once after a 401');
  google.revokeAll();
  await rejectsCode(tokens.get(true), 'DRIVE_ACCESS_REVOKED');
});

test('tokens: refresh tokens are bound to one tenant AND one storage account by the AAD', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: crypto.randomBytes(32).toString('base64') });
  const accountX = oid();
  const sealed = cipher.encrypt('1//test-refresh-token-value', driveTokenContext(TENANT_A, accountX));
  assert.equal(cipher.decrypt(sealed, driveTokenContext(TENANT_A, accountX)), '1//test-refresh-token-value');
  assert.throws(() => cipher.decrypt(sealed, driveTokenContext(TENANT_B, accountX)), (e: CredentialCryptoError) => e.code === 'DECRYPT_FAILED');
  assert.throws(() => cipher.decrypt(sealed, driveTokenContext(TENANT_A, oid())), (e: CredentialCryptoError) => e.code === 'DECRYPT_FAILED');
  assert.throws(() => driveTokenContext('not-an-id', accountX));
});

// ---------------------------------------------------------------- retries and errors

test('errors: classification decides what is retried', () => {
  assert.equal(classifyDriveResponse(503, {}).retryable, true);
  assert.equal(classifyDriveResponse(429, {}).code, 'DRIVE_RATE_LIMITED');
  assert.equal(classifyDriveResponse(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }).retryable, true);
  const full = classifyDriveResponse(403, { error: { errors: [{ reason: 'storageQuotaExceeded' }] } });
  assert.equal(full.code, 'DRIVE_STORAGE_FULL');
  assert.equal(full.retryable, false);
  assert.equal(classifyDriveResponse(404, {}).code, 'DRIVE_FILE_MISSING');
  assert.equal(classifyDriveResponse(403, { error: { errors: [{ reason: 'appNotAuthorizedToFile' }] } }).code, 'DRIVE_ACCESS_DENIED');
  assert.equal(classifyDriveResponse(503, {}, '7').retryAfterMs, 7000);
  assert.equal(backoffMs(3, 1000, 32_000, () => 0.5), 4000);
  assert.equal(backoffMs(10, 1000, 32_000, () => 0.999), 31_968, 'capped');
});

test('retries: 5xx and 429 are retried with backoff, then succeed', async () => {
  const retryEvents: string[] = [];
  const sleeps: number[] = [];
  const { google, client } = setup({ retryEvents, sleeps });
  google.fail(/GET \/drive\/v3\/about/, 503, { times: 2 });
  google.fail(/GET \/drive\/v3\/about/, 429, { headers: { 'Retry-After': '2' } });
  const q = await client.about();
  assert.equal(q.email, 'agency.owner@example.com');
  assert.deepEqual(retryEvents, ['DRIVE_UNAVAILABLE', 'DRIVE_UNAVAILABLE', 'DRIVE_RATE_LIMITED']);
  assert.deepEqual(sleeps, [5, 10, 2000], 'jittered backoff, then Retry-After');
});

test('retries: permanent errors are not retried; the retry budget ends', async () => {
  const retryEvents: string[] = [];
  const { google, client } = setup({ retryEvents });
  await rejectsCode(client.metadata('missingfile000'), 'DRIVE_FILE_MISSING');
  google.fail(/GET \/drive\/v3\/about/, 403, { body: { error: { errors: [{ reason: 'storageQuotaExceeded' }] } } });
  await rejectsCode(client.about(), 'DRIVE_STORAGE_FULL');
  assert.deepEqual(retryEvents, []);
  google.fail(/GET \/drive\/v3\/about/, 500, { times: 10 });
  await rejectsCode(client.about(), 'DRIVE_UNAVAILABLE');
  assert.equal(retryEvents.length, 4, 'four retries after the first try');
});

test('uploads are idempotent: an answer lost after Google stored the file does not make a copy', async () => {
  const { google, client } = setup();
  const parent = await client.createFolder('Test folder', null, { insuraaTenant: TENANT_A });
  google.fail(/POST \/upload\/drive\/v3\/files/, 500, { afterEffect: true });
  const bytes = fakePdf();
  const r = await client.upload({ name: 'doc.pdf', mimeType: 'application/pdf', parentId: parent, appProperties: { insuraaTenant: TENANT_A }, bytes });
  const pdfs = [...google.files.values()].filter((f) => f.mimeType === 'application/pdf');
  assert.equal(pdfs.length, 1, 'exactly one file');
  assert.equal(r.md5, crypto.createHash('md5').update(bytes).digest('hex'));
});

test('uploads are verified: a checksum mismatch moves the new file to the trash and fails', async () => {
  const { google, client } = setup();
  const parent = await client.createFolder('Test folder', null, {});
  google.corruptNextUpload = true;
  await rejectsCode(client.upload({ name: 'doc.pdf', mimeType: 'application/pdf', parentId: parent, appProperties: {}, bytes: fakePdf() }), 'DRIVE_CHECKSUM_MISMATCH');
  const pdf = [...google.files.values()].find((f) => f.mimeType === 'application/pdf')!;
  assert.equal(pdf.trashed, true);
});

test('large uploads use a resumable session; small ones multipart', async () => {
  const { google, client } = setup();
  const parent = await client.createFolder('Test folder', null, {});
  await client.upload({ name: 'small.pdf', mimeType: 'application/pdf', parentId: parent, appProperties: {}, bytes: fakePdf(1024) });
  await client.upload({ name: 'big.pdf', mimeType: 'application/pdf', parentId: parent, appProperties: {}, bytes: fakePdf(MULTIPART_LIMIT + 10) });
  const uploads = google.requests.filter((r) => r.path === '/upload/drive/v3/files').map((r) => r.query.uploadType);
  assert.deepEqual(uploads, ['multipart', 'resumable']);
  assert.ok(google.requests.some((r) => r.method === 'PUT' && r.path.startsWith('/upload/session/')));
});

// ---------------------------------------------------------------- provider and tenant isolation

const provider = (s: ReturnType<typeof setup>, currentTenant: string | null = s.account.tenantId, folders = new MemoryFolderStore()) =>
  new GoogleDriveProvider({ client: () => s.client, folders, currentTenantId: () => currentTenant });

const putInput = (account: DriveAccountRef, over: Record<string, unknown> = {}) => ({
  account,
  kind: 'agency_customer_file' as const,
  documentId: oid(),
  customer: { id: oid(), code: 'CUS-1001', name: 'Test Customer' },
  category: 'KYC',
  fileName: 'kyc.pdf',
  mimeType: 'application/pdf' as const,
  bytes: fakePdf(),
  ...over,
});

test('provider: customer-centred private folders, made once and reused; content round-trips', async () => {
  const s = setup();
  const p = provider(s);
  const first = putInput(s.account);
  const loc = await p.put(first);
  assert.equal(s.google.folders().length, 4, 'root, Customers, the customer, KYC & Identity');
  assert.deepEqual(s.google.folders().map((f) => f.name), ['Insuraa', 'Customers', 'CUS-1001 - Test Customer', 'KYC & Identity']);
  await p.put({ ...putInput(s.account), customer: first.customer, category: 'Identity' });
  assert.equal(s.google.folders().length, 4, 'same customer, same section: no new folder');
  await p.put({ ...putInput(s.account), customer: first.customer, category: 'Receipt' });
  assert.equal(s.google.folders().length, 5, 'a new section folder only');
  const stored = s.google.files.get(loc.fileId)!;
  assert.deepEqual(stored.appProperties, { insuraaTenant: TENANT_A, insuraaDoc: first.documentId, insuraaKind: 'agency_customer_file' });
  const chunks: Buffer[] = [];
  for await (const c of await p.open(s.account, loc, first.documentId)) chunks.push(Buffer.from(c));
  assert.deepEqual(Buffer.concat(chunks), first.bytes);
});

test('provider: policy documents go to Policies/<policy number>; claims, receipts and commissions to their folders', async () => {
  const s = setup();
  const p = provider(s);
  const customer = { id: oid(), code: 'CUS-1002', name: 'Asha Rao' };
  const policy = { id: oid(), number: 'POL/2026/001' };
  await p.put(putInput(s.account, { kind: 'policy_document', documentId: crypto.randomBytes(16).toString('hex'), customer, policy, category: 'Policy Document' }));
  await p.put(putInput(s.account, { customer, policy, category: 'Endorsement' }));
  await p.put(putInput(s.account, { customer, category: 'Claim' }));
  await p.put(putInput(s.account, { customer, category: 'Receipt' }));
  await p.put(putInput(s.account, { kind: 'commission_attachment', documentId: crypto.randomBytes(16).toString('hex'), customer: undefined, category: 'Commission' }));
  const names = s.google.folders().map((f) => f.name);
  assert.deepEqual(names, ['Insuraa', 'Customers', 'CUS-1002 - Asha Rao', 'Policies', 'POL2026001', 'Claims', 'Payments & Receipts', 'Agency', 'Commission Payments']);
  const byName = new Map(s.google.folders().map((f) => [f.name, f]));
  assert.deepEqual(byName.get('POL2026001')!.parents, [byName.get('Policies')!.id]);
  assert.deepEqual(byName.get('Commission Payments')!.parents, [byName.get('Agency')!.id]);
});

test('provider: an upload repeated with its reserved id does not make a second file', async () => {
  const s = setup();
  const p = provider(s);
  const fileId = await p.reserveId(s.account);
  const input = putInput(s.account, { fileId });
  const first = await p.put(input);
  const again = await p.put(input);
  assert.equal(first.fileId, fileId);
  assert.equal(again.fileId, fileId);
  assert.equal([...s.google.files.values()].filter((f) => f.mimeType !== 'application/vnd.google-apps.folder').length, 1);
});

test('isolation: another tenant cannot use, open or remove this tenant’s account or documents', async () => {
  const s = setup({ tenantId: TENANT_A });
  const input = putInput(s.account);
  const loc = await provider(s).put(input);
  const before = s.google.requests.length;
  const asB = provider(s, TENANT_B);
  await rejectsCode(asB.put(putInput(s.account)), 'DRIVE_TENANT_MISMATCH');
  await rejectsCode(asB.open(s.account, loc, input.documentId), 'DRIVE_TENANT_MISMATCH');
  await rejectsCode(asB.remove(s.account, loc), 'DRIVE_TENANT_MISMATCH');
  await rejectsCode(asB.health(s.account), 'DRIVE_TENANT_MISMATCH');
  await rejectsCode(provider(s, null).health(s.account), 'DRIVE_TENANT_MISMATCH');
  assert.equal(s.google.requests.length, before, 'refused before any Drive call');
});

test('isolation: a location can only be used with its own account, and the Drive file must name the same tenant and document', async () => {
  const s = setup();
  const p = provider(s);
  const input = putInput(s.account);
  const loc = await p.put(input);
  const otherAccountSameTenant: DriveAccountRef = { ...s.account, _id: oid() };
  await rejectsCode(p.open(otherAccountSameTenant, loc, input.documentId), 'DRIVE_TENANT_MISMATCH');
  await rejectsCode(p.open(s.account, loc, oid()), 'DRIVE_TENANT_MISMATCH');
  s.google.files.get(loc.fileId)!.appProperties.insuraaTenant = TENANT_B;
  await rejectsCode(p.open(s.account, loc, input.documentId), 'DRIVE_TENANT_MISMATCH');
});

test('the customer’s own vault never goes to Drive, whatever the settings', async () => {
  assert.equal(isDriveEligible('customer_vault'), false);
  assert.equal(uploadTarget('customer_vault', { driveCallsAllowed: true, connectedAccountId: oid() }), 'local');
  const s = setup();
  await rejectsCode(provider(s).put(putInput(s.account, { kind: 'customer_vault' })), 'DRIVE_DOCUMENT_CLASS_NOT_ALLOWED');
  assert.equal(s.google.requests.length, 0);
});

test('a disconnected or revoked account is refused before any call', async () => {
  const s = setup();
  await rejectsCode(provider(s).put(putInput({ ...s.account, status: 'needs_reconnect' })), 'DRIVE_ACCESS_REVOKED');
  await rejectsCode(provider(s).put(putInput({ ...s.account, status: 'disconnected' })), 'DRIVE_ACCOUNT_NOT_CONNECTED');
  assert.equal(s.google.requests.length, 0);
});

test('changed, trashed or removed Drive files are detected; delete only moves to the Drive trash', async () => {
  const s = setup();
  const p = provider(s);
  const input = putInput(s.account);
  const loc = await p.put(input);
  s.google.files.get(loc.fileId)!.bytes = Buffer.from('changed outside Insuraa');
  await rejectsCode(p.open(s.account, loc, input.documentId), 'DRIVE_CHECKSUM_MISMATCH');
  const second = putInput(s.account);
  const loc2 = await p.put(second);
  await p.remove(s.account, loc2);
  assert.equal(s.google.files.get(loc2.fileId)!.trashed, true, 'trashed, still recoverable');
  assert.ok(s.google.files.has(loc2.fileId), 'never permanently deleted');
  await rejectsCode(p.open(s.account, loc2, second.documentId), 'DRIVE_FILE_MISSING');
  s.google.files.delete(loc.fileId);
  await rejectsCode(p.open(s.account, loc, input.documentId), 'DRIVE_FILE_MISSING');
});

test('health: quota and warning levels (70/80/90/95); unlimited accounts have no level', async () => {
  const s = setup();
  s.google.quota = { limit: '1000', usage: '905', usageInDrive: '500' };
  const h = await provider(s).health(s.account);
  assert.equal(h.percentUsed, 90.5);
  assert.equal(quotaWarningLevel(h.percentUsed), 90);
  assert.equal(quotaWarningLevel(69.9), null);
  assert.equal(quotaWarningLevel(95), 95);
  s.google.quota = { usage: '5', usageInDrive: '5' };
  const unlimited = await provider(s).health(s.account);
  assert.equal(unlimited.limit, null);
  assert.equal(quotaWarningLevel(unlimited.percentUsed), null);
});

test('folder names are cleaned (no path, control or bidi characters; at most 100)', () => {
  assert.equal(folderName('CUS-1 – A/B\\C\u0000D‮E'), 'CUS-1 – ABCDE');
  assert.equal(folderName('   '), 'Unnamed');
  assert.equal(folderName('x'.repeat(150)).length, 100);
});

// ---------------------------------------------------------------- existing documents stay where they are

test('existing records (no location) stay on the server disk; malformed locations are errors, not guesses', () => {
  assert.deepEqual(locationOf({}), { provider: 'local' });
  assert.deepEqual(locationOf({ location: null }), { provider: 'local' });
  const good = { provider: 'google_drive', accountId: oid(), fileId: 'drv0000011abcdef', folderId: 'drv0000022abcdef', md5: 'a'.repeat(32) };
  assert.deepEqual(locationOf({ location: good }), good);
  assert.throws(() => locationOf({ location: { ...good, fileId: '../etc/passwd' } }));
  assert.throws(() => locationOf({ location: { provider: 's3' } }));
});

test('new uploads stay on the server while the gate is closed', () => {
  for (const kind of ['agency_customer_file', 'policy_document', 'commission_attachment', 'customer_vault'] as const) {
    assert.equal(uploadTarget(kind, { driveCallsAllowed: false, connectedAccountId: oid() }), 'local');
  }
  assert.equal(uploadTarget('agency_customer_file', { driveCallsAllowed: true, connectedAccountId: null }), 'local');
  assert.equal(uploadTarget('agency_customer_file', { driveCallsAllowed: true, connectedAccountId: oid() }), 'google_drive');
});

// ---------------------------------------------------------------- schemas (proposal), audit

test('schemas: one active account per tenant (no sharding), a Google account bound to one tenant', () => {
  const idx = storageAccountSchema.indexes();
  assert.ok(idx.some(([k, o]) => JSON.stringify(k) === '{"tenantId":1}' && o?.unique && JSON.stringify(o.partialFilterExpression) === '{"active":true}'));
  assert.ok(idx.some(([k, o]) => JSON.stringify(k) === '{"googleUserId":1}' && o?.unique));
  assert.ok(storageFolderSchema.indexes().some(([k, o]) => JSON.stringify(k) === '{"accountId":1,"key":1}' && o?.unique));
  assert.equal(storageAccountSchema.path('refreshToken'), undefined, 'no token field');
  assert.equal(mongoose.modelNames().includes('StorageAccount'), false, 'not registered: no collection is created yet');
  const conn = mongoose.createConnection();
  const Account = conn.model('StorageAccountProposal', storageAccountSchema);
  const a = new Account({ tenantId: TENANT_A, provider: 'google_drive', googleUserId: '1098', email: 'A@Example.com', status: 'connected', connectedBy: oid(), connectedAt: new Date() });
  assert.equal(a.validateSync(), undefined);
  assert.equal(a.active, true);
  a.status = 'disconnected';
  a.validateSync();
  assert.equal(a.active, false);
  assert.throws(() => new Account({ refreshToken: 'x' }), /not in schema|strict/i, 'strict: unknown fields refused');
});

test('audit entries carry ids and codes only; Google tokens are redacted anywhere', () => {
  const entry = driveAuditEntry({ action: 'document.downloaded', tenantId: TENANT_A, userId: oid(), documentId: oid(), storageAccountId: oid(), code: 'OK', documentKind: 'agency_customer_file' });
  assert.equal(entry.resourceType, 'Tenant');
  assert.deepEqual(Object.keys(entry.metadata).sort(), ['code', 'documentId', 'documentKind', 'storageAccountId', 'tenantId']);
  assert.equal(driveAuditEntry({ action: 'storage.account_revoked', tenantId: TENANT_A, documentId: 'drv-file-id-not-an-oid' }).metadata.documentId, undefined);
  assert.throws(() => driveAuditEntry({ action: 'drive.whatever' as never, tenantId: TENANT_A }));
  const clean = JSON.stringify(sanitizeAuditMetadata({ note: 'ya29.a0AfH6SMBexampletokenvalue', other: 'refresh 1//0gexampleRefreshTokenValue123', code: '4/0AY0e-exampleAuthCode12345', secret: 'GOCSPX-exampleSecret12', verifier: 'abc' }));
  assert.doesNotMatch(clean, /ya29\.a0|1\/\/0gexample|4\/0AY0e|GOCSPX-example|"abc"/);
});

// ---------------------------------------------------------------- environment

const baseEnv = (appEnv: 'development' | 'production' | 'test', over: Record<string, string> = {}) => ({
  APP_ENV: appEnv,
  NODE_ENV: appEnv,
  PLATFORM_MONGODB_URI: `mongodb://localhost:27017/insuraa_platform${appEnv === 'production' ? '' : appEnv === 'test' ? '_test' : '_dev'}`,
  JWT_SECRET: 'a'.repeat(40),
  JWT_REFRESH_SECRET: 'b'.repeat(40),
  ...over,
});
const problems = (src: Record<string, string>) => {
  const r = parseEnv(src);
  return r.ok ? [] : r.problems;
};

test('env: Drive is off by default; mock needs a localhost fake and is refused in production', () => {
  const r = parseEnv(baseEnv('development'));
  assert.ok(r.ok);
  assert.equal(r.ok && r.env.GOOGLE_DRIVE_STORAGE_MODE, 'off');
  assert.equal(r.ok && r.env.GOOGLE_DRIVE_COMPLIANCE_APPROVED, false);
  assert.ok(problems(baseEnv('development', { GOOGLE_DRIVE_STORAGE_MODE: 'mock' })).some((p) => p.startsWith('GOOGLE_DRIVE_API_BASE_URL')));
  assert.ok(problems(baseEnv('development', { GOOGLE_DRIVE_STORAGE_MODE: 'mock', GOOGLE_DRIVE_API_BASE_URL: 'https://www.googleapis.com' })).some((p) => /localhost/.test(p)));
  assert.equal(problems(baseEnv('development', { GOOGLE_DRIVE_STORAGE_MODE: 'mock', GOOGLE_DRIVE_API_BASE_URL: MOCK_BASE })).length, 0);
  assert.ok(problems(baseEnv('production', { GOOGLE_DRIVE_STORAGE_MODE: 'mock', GOOGLE_DRIVE_API_BASE_URL: MOCK_BASE })).some((p) => /mock is not allowed/.test(p)));
});

test('env: live with missing or wrong Google values still starts (warning, Drive unavailable); never in tests', () => {
  const key = crypto.randomBytes(32).toString('base64');
  const bare = parseEnv(baseEnv('development', { GOOGLE_DRIVE_STORAGE_MODE: 'live', CREDENTIAL_ENCRYPTION_KEY: key }));
  assert.ok(bare.ok, JSON.stringify(!bare.ok && bare.problems));
  const w = bare.ok ? bare.warnings.join(' ') : '';
  for (const name of ['GOOGLE_DRIVE_COMPLIANCE_APPROVED', 'GOOGLE_DRIVE_APPROVAL_REFERENCE', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_DRIVE_OAUTH_REDIRECT_URI']) assert.match(w, new RegExp(name), `${name} named in the warning`);
  assert.match(w, /stays unavailable/);
  // Production with placeholders: starts, wrong values are dropped and never echoed.
  const prod = parseEnv({
    ...baseEnv('production', { GOOGLE_DRIVE_STORAGE_MODE: 'live', GOOGLE_DRIVE_COMPLIANCE_APPROVED: 'true', GOOGLE_DRIVE_APPROVAL_REFERENCE: 'owner', GOOGLE_OAUTH_CLIENT_ID: '<<FILL-secret-looking>>', GOOGLE_OAUTH_CLIENT_SECRET: 'short', GOOGLE_DRIVE_OAUTH_REDIRECT_URI: 'not a url' }),
    PLATFORM_MONGODB_URI: 'mongodb+srv://u:p@prod.example.mongodb.net/insuraa_platform',
    JWT_SECRET: 'c'.repeat(48),
    JWT_REFRESH_SECRET: 'd'.repeat(48),
    ATLAS_ORG_ID: 'ab'.repeat(12),
    ATLAS_SERVICE_ACCOUNT_CLIENT_ID: `mdb_sa_id_${'e'.repeat(24)}`,
    ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: `mdb_sa_sk_${'f'.repeat(30)}`,
    ATLAS_TENANT_ACCESS_CIDRS: '203.0.113.10/32',
    CREDENTIAL_ENCRYPTION_KEY: key,
  });
  const prodProblems = prod.ok ? [] : prod.problems;
  assert.ok(!prodProblems.some((p) => /GOOGLE/.test(p)), `no Google problem stops production: ${prodProblems.join(' | ')}`);
  if (prod.ok) {
    assert.equal(prod.env.GOOGLE_OAUTH_CLIENT_ID, undefined);
    assert.equal(prod.env.GOOGLE_OAUTH_CLIENT_SECRET, undefined);
    assert.equal(prod.env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI, undefined);
    assert.doesNotMatch(prod.warnings.join(' '), /FILL-secret-looking|short\b.*short/);
  }
  const full = {
    GOOGLE_DRIVE_STORAGE_MODE: 'live',
    GOOGLE_DRIVE_COMPLIANCE_APPROVED: 'true',
    GOOGLE_DRIVE_APPROVAL_REFERENCE: 'GOOGLE-CASE-TEST',
    GOOGLE_OAUTH_CLIENT_ID: MOCK_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: 'test-client-secret-value',
    GOOGLE_DRIVE_OAUTH_REDIRECT_URI: 'https://api.example.test/api/v1/storage/google/callback',
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  };
  const ok = parseEnv(baseEnv('development', full));
  assert.ok(ok.ok, JSON.stringify(!ok.ok && ok.problems));
  assert.ok(ok.ok && !ok.warnings.some((w) => /GOOGLE/.test(w)), 'a complete live configuration has no Google warning');
  assert.equal(ok.ok && ok.env.GOOGLE_OAUTH_CLIENT_ID, MOCK_CLIENT_ID);
  const http = parseEnv(baseEnv('development', { ...full, GOOGLE_DRIVE_OAUTH_REDIRECT_URI: 'http://api.example.test/cb' }));
  assert.ok(http.ok && http.warnings.some((w) => /must be https/.test(w)) && http.env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI === undefined);
  assert.ok(problems(baseEnv('test', full)).some((p) => /refused when APP_ENV=test/.test(p)));
  const notApproved = parseEnv(baseEnv('development', { ...full, GOOGLE_DRIVE_COMPLIANCE_APPROVED: 'false' }));
  assert.ok(notApproved.ok);
  assert.doesNotMatch(JSON.stringify(notApproved.warnings), /test-client-secret-value/, 'warnings never contain values');
});

// ---------------------------------------------------------------- whole suite

test('across every fake made in this file, no request touched permissions, sharing links or a non-mock host', () => {
  const all = MockGoogleDrive.instances.flatMap((m) => m.requests);
  assert.ok(all.length > 50, 'the suite exercised the fake');
  for (const r of all) {
    assert.doesNotMatch(r.path, /permissions/i);
    assert.doesNotMatch(r.query.fields ?? '', /webViewLink|webContentLink|permissions/i);
  }
  assert.ok(!all.some((r) => r.method === 'DELETE'), 'nothing is ever permanently deleted');
});

