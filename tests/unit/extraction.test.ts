/**
 * AI policy extraction (milestone 1) end to end in-process: real Express app (HTTP uploads), an
 * in-memory MongoDB, generated sample PDFs and a LOCAL MOCK OpenAI server. No real OpenAI request
 * is possible: OPENAI_BASE_URL is the mock, and the env rules refuse a non-local address in tests.
 *
 * The first-12-pages rule is checked on what actually leaves the server: every attached PDF the mock
 * receives is opened and counted, and every prompt is searched for text of pages above 12.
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
import { bigScanPdf, corruptPdf, encryptedPdf, mixedPdf, pageCount, scannedPdf, tablePdf, textPdf } from '../support/makePdfs.js';

let rs: MongoMemoryReplSet;
let mock: MockOpenAI;
let server: Server;
let base = '';
let tmpDir = '';
let seq = 0;
const m = {} as {
  env: typeof import('../../src/config/env.js').env;
  createApp: typeof import('../../src/app.js').createApp;
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  AuthService: typeof import('../../src/modules/auth/auth.service.js');
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  ExtractionJob: typeof import('../../src/modules/platform/extractions/extractionJob.model.js').ExtractionJob;
  AiCreditLedger: typeof import('../../src/modules/platform/extractions/aiCreditLedger.model.js').AiCreditLedger;
  ExtractionWorker: typeof import('../../src/jobs/extraction.worker.js').ExtractionWorker;
  LocalDiskStore: typeof import('../../src/modules/platform/extractions/storage/localDiskStore.js').LocalDiskStore;
  setTempFileStore: typeof import('../../src/modules/platform/extractions/storage/localDiskStore.js').setTempFileStore;
  refundJob: typeof import('../../src/modules/platform/extractions/credits.js').refundJob;
  limitPages: typeof import('../../src/modules/platform/extractions/pdf/pdfThread.js').limitPages;
  runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;
};

type Who = { token: string; tid: string; tenantId: Types.ObjectId; userId: Types.ObjectId };

/** A new company (trial: 50 AI credits) with its owner signed in. */
const company = async (): Promise<Who> => {
  const email = `ext${++seq}@example.com`;
  const { tenant, owner } = await m.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: `Ext Co ${seq}`, owner: { name: 'Ext Owner', email, password: 'password123' }, enforceSingleTrial: false }));
  const login = await m.AuthService.login({ email, password: 'password123' }, {});
  const r = login.result as { tokens: { accessToken: string } };
  return { token: r.tokens.accessToken, tid: tenant._id.toString(), tenantId: tenant._id, userId: owner._id };
};
/** Another user of the same company (role staff, may upload). */
const colleague = async (of: Who): Promise<Who> => {
  const email = `colleague${++seq}@example.com`;
  const user = await m.User.create({ name: 'Colleague', email, password: 'password123' });
  await m.Membership.create({ userId: user._id, tenantId: of.tenantId, role: 'staff', status: 'active', joinedAt: new Date() });
  const login = await m.AuthService.login({ email, password: 'password123' }, {});
  return { ...of, token: (login.result as { tokens: { accessToken: string } }).tokens.accessToken, userId: user._id };
};

const call = async (who: Who, method: string, p: string, body?: FormData, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}/api/v1/app/policy-extractions${p}`, { method, headers: { Authorization: `Bearer ${who.token}`, 'X-Tenant-Id': who.tid, ...headers }, body });
  return { status: res.status, json: (await res.json()) as { data?: any; code?: string; message?: string } };
};
// Test change (type detection): no insurance type is sent; the AI detects it from the document.
const upload = (who: Who, bytes: Buffer, opts: { key?: string; name?: string } = {}) => {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type: 'application/pdf' }), opts.name ?? 'sample-policy.pdf');
  return call(who, 'POST', '', fd, { 'Idempotency-Key': opts.key ?? `key-${crypto.randomBytes(8).toString('hex')}` });
};
const worker = (nodeId = 'node-a', leaseMs = 60_000) => new m.ExtractionWorker(new m.LocalDiskStore(tmpDir, nodeId), leaseMs);
/** Runs the worker until the job is finished; returns the job as the API shows it. */
const finish = async (who: Who, id: string) => {
  const w = worker();
  for (let i = 0; i < 50; i++) {
    await w.tick();
    const r = await call(who, 'GET', `/${id}`);
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(r.json.data?.status)) return r.json.data;
  }
  throw new Error('job did not finish');
};
const creditsUsed = async (who: Who) => (await m.Tenant.findById(who.tenantId).lean())!.entitlements.aiCredits.used;
const ledger = (jobId: string) => m.AiCreditLedger.find({ jobId: new Types.ObjectId(jobId) }).lean();
const storedFiles = () => [...fs.readdirSync(tmpDir).filter((f) => f.endsWith('.pdf')), ...fs.readdirSync(path.join(tmpDir, 'incoming'))];
/**
 * Test change (persistent drafts): a successful result's PDF moves to the agency's document store;
 * only a failed reading that can be retried keeps its temporary file. Everything else must be gone.
 */
const leftovers = async () => {
  const kept = new Set((await m.ExtractionJob.find({ status: { $in: ['COMPLETED', 'FAILED'] }, savedPolicyId: null, 'storage.documentKey': { $ne: null } }).select('storage').lean()).map((j) => `${j.storage.documentKey}.pdf`));
  return storedFiles().filter((f) => !kept.has(f));
};
const highestPageInPrompt = (prompt: string) => Math.max(0, ...[...prompt.matchAll(/Sample text for page (\d+)/g)].map((x) => Number(x[1])), ...[...prompt.matchAll(/--- Page (\d+) ---/g)].map((x) => Number(x[1])));

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mock = new MockOpenAI();
  const mockUrl = await mock.start();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-ext-test-'));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_extraction_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    AI_EXTRACTION_ENABLED: 'true',
    OPENAI_API_KEY: 'sk-test-mock-key-not-a-real-key-000000',
    OPENAI_BASE_URL: mockUrl,
    OPENAI_REQUEST_TIMEOUT_MS: '1500',
    PDF_MAX_FILE_SIZE_MB: '30',
    EXTRACTION_TMP_DIR: tmpDir,
    POLICY_DOCUMENTS_DIR: path.join(tmpDir, 'policy-documents'),
    EXTRACTION_NODE_ID: 'node-a',
    EXTRACTION_JOB_TIMEOUT_MS: '120000',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RATE_LIMIT_MAX_REQUESTS: '100000',
  });
  m.env = (await import('../../src/config/env.js')).env;
  m.createApp = (await import('../../src/app.js')).createApp;
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.AuthService = await import('../../src/modules/auth/auth.service.js');
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.ExtractionJob = (await import('../../src/modules/platform/extractions/extractionJob.model.js')).ExtractionJob;
  m.AiCreditLedger = (await import('../../src/modules/platform/extractions/aiCreditLedger.model.js')).AiCreditLedger;
  m.ExtractionWorker = (await import('../../src/jobs/extraction.worker.js')).ExtractionWorker;
  ({ LocalDiskStore: m.LocalDiskStore, setTempFileStore: m.setTempFileStore } = await import('../../src/modules/platform/extractions/storage/localDiskStore.js'));
  m.refundJob = (await import('../../src/modules/platform/extractions/credits.js')).refundJob;
  m.limitPages = (await import('../../src/modules/platform/extractions/pdf/pdfThread.js')).limitPages;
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
  m.env.AI_EXTRACTION_ENABLED = true;
  m.env.OPENAI_API_KEY = 'sk-test-mock-key-not-a-real-key-000000';
});

after(async () => {
  // Every request that left the server went to the local mock and respected the 12-page limit.
  assert.ok(m.env.OPENAI_BASE_URL.startsWith('http://127.0.0.1:'), 'only the local mock was used');
  for (const r of mock.requests) {
    assert.ok(highestPageInPrompt(r.prompt) <= 12, 'no prompt contains text above page 12');
    if (r.pdf) assert.ok((await pageCount(r.pdf)) <= 12, 'no attached PDF has more than 12 pages');
  }
  server?.close();
  await mongoose.disconnect();
  await mock.stop();
  await rs.stop({ doCleanup: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------

test('4-page text PDF: read in full, Motor schema kept exactly, 1 credit charged, files deleted', async () => {
  const who = await company();
  mock.detect = 'Motor';
  const res = await upload(who, await textPdf(4));
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.data.status, 'QUEUED');
  const before = mock.requests.length;
  const job = await finish(who, res.json.data.id);
  assert.equal(job.status, 'COMPLETED', JSON.stringify(job.error));
  assert.deepEqual(job.pages, { original: 4, processed: 4, excluded: 0, maxPages: 12 });
  assert.equal(job.method, 'text');
  assert.equal(job.insuranceType, 'Motor', 'detected from the document');
  assert.ok(!('maturity_amount' in job.result.ai_data), 'Life-only fields are not part of a Motor result');
  assert.ok('own_damage_premium' in job.result.ai_data && 'tp_premium' in job.result.ai_data && 'policy_login_date' in job.result.ai_data, 'form fields present');
  assert.ok('class_of_vehicle' in job.result.ai_data && 'chasis_no' in job.result.ai_data, 'PHP field names kept');
  assert.equal(job.result.ai_data.customer_name, 'Sample Holder');
  assert.equal(job.result.ai_data.engine_number, null, 'missing -> null');
  assert.ok(job.result.missingFields.includes('engine_number'));
  assert.deepEqual(job.result.sourcePages, { customer_name: 1, policy_number: 1, total_premium: 2 }, 'page 99 is outside the processed pages and dropped');
  const sent = mock.requests[before];
  assert.equal(sent.pdf, null, 'text path: no PDF attached');
  assert.equal(sent.model, 'gpt-4o-mini', 'always the standard model');
  assert.equal(highestPageInPrompt(sent.prompt), 4);
  assert.deepEqual(job.credit, { charged: true, refunded: false, settled: true });
  assert.equal(await creditsUsed(who), 1);
  assert.deepEqual((await ledger(job.id)).map((l) => l.kind), ['debit']);
  assert.deepEqual(await leftovers(), [], 'no temporary file left');
});

test('12, 13, 50 and 500 pages: at most 12 pages are read; the rest never reach the AI', async () => {
  for (const [pages, type] of [[12, 'Health'], [13, 'Life'], [50, 'Home'], [500, 'Travel']] as const) {
    const who = await company();
    mock.detect = type;
    const res = await upload(who, await textPdf(pages));
    const before = mock.requests.length;
    const job = await finish(who, res.json.data.id);
    assert.equal(job.status, 'COMPLETED', `${pages}: ${JSON.stringify(job.error)}`);
    assert.deepEqual(job.pages, { original: pages, processed: Math.min(pages, 12), excluded: Math.max(0, pages - 12), maxPages: 12 });
    const prompt = mock.requests[before].prompt;
    assert.equal(highestPageInPrompt(prompt), Math.min(pages, 12), `${pages}: highest page sent`);
    assert.ok(!prompt.includes('Sample text for page 13.'));
    if (pages > 12) assert.ok(job.result.warnings[0].startsWith(`Only the first 12 of ${pages} pages were read`));
    assert.equal(job.insuranceType, type);
    assert.equal(mock.requests[before].model, 'gpt-4o-mini');
    if (type === 'Home' || type === 'Travel') assert.ok('other_policy_type' in job.result.ai_data && 'additional_details' in job.result.ai_data);
  }
  assert.deepEqual(await leftovers(), []);
});

test('scanned PDF (30 image pages): only a verified 12-page copy is attached for the AI', async () => {
  const who = await company();
  mock.detect = 'Commercial';
  const res = await upload(who, await scannedPdf(30));
  const before = mock.requests.length;
  const job = await finish(who, res.json.data.id);
  assert.equal(job.status, 'COMPLETED', JSON.stringify(job.error));
  assert.equal(job.method, 'ai-vision');
  assert.deepEqual(job.pages, { original: 30, processed: 12, excluded: 18, maxPages: 12 });
  const sent = mock.requests[before];
  assert.ok(sent.pdf, 'the limited copy was attached');
  assert.equal(await pageCount(sent.pdf!), 12, 'attached PDF has exactly 12 pages');
  assert.equal(sent.model, 'gpt-4o-mini', 'scanned PDFs use the standard model too');
  assert.ok(job.result.warnings.some((w: string) => w.includes('scanned PDF')));
  assert.deepEqual(await leftovers(), []);
});

test('mixed text and scanned pages: the 12-page-limited copy is read as images too', async () => {
  const who = await company();
  const kinds: ('text' | 'image')[] = ['text', 'image', 'text', 'image', 'image', 'text', 'text', 'text', 'text', 'text', 'text', 'text', 'image', 'image'];
  mock.detect = 'Life';
  const res = await upload(who, await mixedPdf(kinds));
  const before = mock.requests.length;
  const job = await finish(who, res.json.data.id);
  assert.equal(job.status, 'COMPLETED', JSON.stringify(job.error));
  assert.equal(job.method, 'ai-vision');
  assert.equal(await pageCount(mock.requests[before].pdf!), 12);
  assert.ok(job.result.warnings.some((w: string) => w.startsWith('Pages 2, 4, 5 had no readable text')));
});

test('corrupt and encrypted PDFs fail clearly and are refunded (no usable result), with no retry', async () => {
  for (const [bytes, code] of [[corruptPdf(), 'PDF_CORRUPT'], [await encryptedPdf(), 'PDF_ENCRYPTED']] as const) {
    const who = await company();
    const res = await upload(who, bytes as Buffer);
    assert.equal(res.status, 201);
    const before = mock.requests.length;
    const job = await finish(who, res.json.data.id);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.error.code, code);
    assert.deepEqual(job.credit, { charged: true, refunded: true, settled: false });
    assert.equal(job.canRetry, false);
    assert.equal(await creditsUsed(who), 0);
    assert.equal(mock.requests.length, before, 'nothing sent to the AI');
  }
  assert.deepEqual(await leftovers(), []);
});

test('not a PDF and oversized uploads are refused before any job or charge', async () => {
  const who = await company();
  const png = await upload(who, Buffer.from('\x89PNG\r\n\x1a\n not a pdf'), { name: 'photo.pdf' });
  assert.equal(png.status, 400);
  assert.equal(png.json.code, 'NOT_A_PDF');
  const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(31 * 1024 * 1024)]);
  const tooBig = await upload(who, big);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.json.code, 'FILE_TOO_LARGE');
  assert.equal(await m.ExtractionJob.countDocuments({ tenantId: who.tenantId }), 0);
  assert.equal(await creditsUsed(who), 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await leftovers(), [], 'refused uploads are deleted');
});

test('security audit: an infected PDF (or a scanner that cannot answer) is refused before any job or charge', async () => {
  const { setScanner } = await import('../../src/modules/tenant/vault/vault.storage.js');
  const who = await company();
  try {
    setScanner({ name: 'fake', scan: async () => 'infected' as const });
    const infected = await upload(who, await textPdf(2));
    assert.equal(infected.status, 422);
    assert.equal(infected.json.code, 'FILE_BLOCKED');
    setScanner({ name: 'fake', scan: async () => 'error' as const });
    const unchecked = await upload(who, await textPdf(2));
    assert.equal(unchecked.status, 503);
    assert.equal(unchecked.json.code, 'SCAN_UNAVAILABLE');
  } finally {
    setScanner(null);
  }
  assert.equal(await m.ExtractionJob.countDocuments({ tenantId: who.tenantId }), 0);
  assert.equal(await creditsUsed(who), 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await leftovers(), [], 'refused uploads are deleted');
});

test('switched off or missing key: uploads refused (no charge); key gone after acceptance -> refunded', async () => {
  const who = await company();
  m.env.AI_EXTRACTION_ENABLED = false;
  const off = await upload(who, await textPdf(1));
  assert.equal(off.status, 503);
  assert.equal(off.json.code, 'AI_EXTRACTION_DISABLED');
  assert.equal((await call(who, 'GET', '/config')).json.data.available, false);
  m.env.AI_EXTRACTION_ENABLED = true;
  m.env.OPENAI_API_KEY = undefined;
  const noKey = await upload(who, await textPdf(1));
  assert.equal(noKey.status, 503);
  assert.equal(noKey.json.code, 'AI_EXTRACTION_NOT_CONFIGURED');
  assert.ok(!JSON.stringify(noKey.json).includes('sk-'), 'no key material in the response');
  assert.equal(await creditsUsed(who), 0);
  m.env.OPENAI_API_KEY = 'sk-test-mock-key-not-a-real-key-000000';
  const accepted = await upload(who, await textPdf(2));
  m.env.OPENAI_API_KEY = undefined;
  const job = await finish(who, accepted.json.data.id);
  assert.equal(job.error.code, 'AI_CONFIG_ERROR');
  assert.deepEqual(job.credit, { charged: true, refunded: true, settled: false });
  assert.equal(await creditsUsed(who), 0);
  assert.deepEqual((await ledger(job.id)).map((l) => l.kind).sort(), ['debit', 'refund']);
});

test('AI timeout (after retries) and invalid AI replies are refunded; one bad reply is retried', async () => {
  const who = await company();
  mock.next.push({ kind: 'delay', ms: 2500 }, { kind: 'delay', ms: 2500 }, { kind: 'delay', ms: 2500 });
  const slow = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
  assert.equal(slow.error.code, 'AI_TIMEOUT');
  assert.equal(slow.credit.refunded, true);

  mock.next.push({ kind: 'raw', content: 'this is not json' }, { kind: 'raw', content: '[1,2,3]' });
  const bad = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
  assert.equal(bad.error.code, 'AI_INVALID_RESPONSE');
  assert.equal(bad.credit.refunded, true);

  mock.next.push({ kind: 'raw', content: '{"unrelated": true}' });
  const retried = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
  assert.equal(retried.status, 'COMPLETED', 'second reply was valid');
  assert.equal(await creditsUsed(who), 1, 'two refunds, one charge kept');
});

test('AI file too large: OpenAI refusal and our own size check both refund; nothing oversized is sent', async () => {
  const who = await company();
  mock.next.push({ kind: 'status', status: 413, message: 'Request too large' });
  const refused = await finish(who, (await upload(who, await scannedPdf(3))).json.data.id);
  assert.equal(refused.error.code, 'AI_FILE_TOO_LARGE');
  assert.equal(refused.credit.refunded, true);

  // 12 incompressible scan pages: the limited copy is over the AI file limit (20 MB).
  const before = mock.requests.length;
  const huge = await finish(who, (await upload(who, await bigScanPdf(13, 820))).json.data.id);
  assert.equal(huge.error.code, 'AI_FILE_TOO_LARGE', JSON.stringify(huge));
  assert.equal(huge.pages.processed, 12);
  assert.equal(huge.credit.refunded, true);
  assert.equal(mock.requests.length, before, 'the oversized copy was never sent');
  assert.deepEqual(await leftovers(), []);
});

test('credits: no credit left -> refused before upload; refunds happen once only', async () => {
  const who = await company();
  await m.Tenant.updateOne({ _id: who.tenantId }, { $set: { 'entitlements.aiCredits.used': 50 } });
  const none = await upload(who, await textPdf(1));
  assert.equal(none.status, 403);
  assert.equal(none.json.code, 'AI_CREDITS_EXHAUSTED');
  await m.Tenant.updateOne({ _id: who.tenantId }, { $set: { 'entitlements.aiCredits.used': 49 } });
  const last = await upload(who, await textPdf(1));
  assert.equal(last.status, 201);
  assert.equal(await creditsUsed(who), 50, 'never more than assigned');
  const id = new Types.ObjectId(last.json.data.id);
  await m.ExtractionJob.updateOne({ _id: id }, { $set: { status: 'FAILED' } });
  const results = await Promise.all([m.refundJob(id, 'TEST_REFUND'), m.refundJob(id, 'TEST_REFUND'), m.refundJob(id, 'TEST_REFUND')]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await creditsUsed(who), 49);
  assert.equal((await ledger(id.toString())).filter((l) => l.kind === 'refund').length, 1);
  // The job was ended by hand (no worker): the instance sweep removes its leftover file.
  assert.equal(await worker().sweepLocal(), 1);
  assert.deepEqual(await leftovers(), []);
});

test('duplicate submissions (same Idempotency-Key, sequential and parallel) create one job and one charge', async () => {
  const who = await company();
  const pdf = await textPdf(2);
  const first = await upload(who, pdf, { key: 'same-key-0001' });
  const again = await upload(who, pdf, { key: 'same-key-0001' });
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.json.data.id, first.json.data.id);
  const parallel = await Promise.all([upload(who, pdf, { key: 'race-key-0002' }), upload(who, pdf, { key: 'race-key-0002' }), upload(who, pdf, { key: 'race-key-0002' })]);
  assert.equal(new Set(parallel.map((p) => p.json.data.id)).size, 1);
  assert.equal(await m.ExtractionJob.countDocuments({ tenantId: who.tenantId }), 2);
  assert.equal(await creditsUsed(who), 2);
  const missing = await call(who, 'POST', '', new FormData());
  assert.equal(missing.json.code, 'IDEMPOTENCY_KEY_REQUIRED');
  // Polling never charges.
  for (let i = 0; i < 5; i++) await call(who, 'GET', `/${first.json.data.id}`);
  assert.equal(await creditsUsed(who), 2);
  await finish(who, first.json.data.id);
  await finish(who, parallel[0].json.data.id);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await leftovers(), []);
});

test('cancel: while queued or during the AI call -> stopped, refunded, file deleted', async () => {
  const who = await company();
  const queued = await upload(who, await textPdf(2));
  const c1 = await call(who, 'POST', `/${queued.json.data.id}/cancel`);
  assert.equal(c1.json.data.status, 'CANCELLED');
  assert.equal(c1.json.data.credit.refunded, true);
  assert.deepEqual(await leftovers(), []);

  const running = await upload(who, await textPdf(2));
  mock.next.push({ kind: 'delay', ms: 1400 });
  const w = worker('node-a', 1500); // lease renewals every second notice the cancel
  const tick = w.tick();
  for (let i = 0; i < 100 && (await m.ExtractionJob.findById(running.json.data.id).lean())!.stage !== 'AI_READING'; i++) await new Promise((r) => setTimeout(r, 20));
  const c2 = await call(who, 'POST', `/${running.json.data.id}/cancel`);
  assert.equal(c2.json.data.status, 'CANCELLED', 'ended at once, not when the worker notices');
  assert.equal(c2.json.data.credit.refunded, true);
  await tick;
  const done = (await call(who, 'GET', `/${running.json.data.id}`)).json.data;
  assert.equal(done.status, 'CANCELLED');
  assert.equal(done.credit.refunded, true, 'no usable result, so the credit comes back');
  assert.equal(await creditsUsed(who), 0);
  assert.deepEqual(await leftovers(), []);
});

test('restart recovery: continues from the original or the 12-page copy; never from a missing or changed file', async () => {
  const who = await company();
  const expire = (id: string) => m.ExtractionJob.updateOne({ _id: id }, { $set: { 'lease.expiresAt': new Date(Date.now() - 1000) } });

  // a) crashed right after claiming: the original is still there -> processed (attempt 2).
  const a = (await upload(who, await textPdf(3))).json.data.id;
  assert.ok(await worker().claim());
  await expire(a);
  const ja = await finish(who, a);
  assert.equal(ja.status, 'COMPLETED');
  assert.equal((await m.ExtractionJob.findById(a).lean())!.attempts, 2);

  // b) crashed after the 12-page copy was made (original already set aside) -> continues from the copy.
  const b = (await upload(who, await textPdf(20))).json.data.id;
  const claimed = (await worker().claim())!;
  const store = new m.LocalDiskStore(tmpDir, 'node-a');
  const limitedKey = store.newKey();
  const lim = await m.limitPages(store.pathOf(claimed.storage.originalKey!), store.pathOf(limitedKey), 12, 30_000);
  await m.ExtractionJob.updateOne({ _id: b }, { $set: { 'storage.state': 'LIMITED', 'storage.limitedKey': limitedKey, 'storage.limitedSha256': lim.limitedSha256, 'storage.originalKey': null, 'storage.documentKey': claimed.storage.originalKey, 'pages.original': lim.originalPages, 'pages.processed': lim.processedPages } });
  await expire(b);
  const jb = await finish(who, b);
  assert.equal(jb.status, 'COMPLETED');
  assert.deepEqual(jb.pages, { original: 20, processed: 12, excluded: 8, maxPages: 12 });

  // c) the file disappeared (e.g. a new container) -> FILE_UNAVAILABLE, refunded.
  const c = (await upload(who, await textPdf(2))).json.data.id;
  const cj = (await m.ExtractionJob.findById(c).lean())!;
  await store.remove(cj.storage.originalKey!);
  const jc = await finish(who, c);
  assert.equal(jc.error.code, 'FILE_UNAVAILABLE');
  assert.equal(jc.credit.refunded, true);

  // d) the file changed on disk -> SHA-256 mismatch, refused, refunded.
  const d = (await upload(who, await textPdf(2))).json.data.id;
  const dj = (await m.ExtractionJob.findById(d).lean())!;
  fs.writeFileSync(store.pathOf(dj.storage.originalKey!), await textPdf(30));
  const before = mock.requests.length;
  const jd = await finish(who, d);
  assert.equal(jd.error.code, 'FILE_INTEGRITY_FAILED');
  assert.equal(jd.credit.refunded, true);
  assert.equal(mock.requests.length, before);

  // e) interrupted too often -> stops after 2 attempts, refunded.
  const e = (await upload(who, await textPdf(2))).json.data.id;
  await m.ExtractionJob.updateOne({ _id: e }, { $set: { status: 'PROCESSING', attempts: 2, 'lease.owner': 'dead', 'lease.expiresAt': new Date(Date.now() - 1000) } });
  const je = await finish(who, e);
  assert.equal(je.error.code, 'JOB_RECOVERY_LIMIT');
  assert.equal(je.credit.refunded, true);

  // f) past its deadline with nobody running it (any instance sweeps) -> JOB_TIMEOUT, refunded.
  const f = (await upload(who, await textPdf(2))).json.data.id;
  await m.ExtractionJob.updateOne({ _id: f }, { $set: { deadlineAt: new Date(Date.now() - 1000) } });
  assert.equal(await worker('node-b').sweepDeadlines(), 1);
  const jf = (await call(who, 'GET', `/${f}`)).json.data;
  assert.equal(jf.error.code, 'JOB_TIMEOUT');
  assert.equal(jf.credit.refunded, true);
  await worker().sweepLocal();
  assert.deepEqual(await leftovers(), []);
});

test('instance isolation: another instance never claims a job whose file it does not hold', async () => {
  const who = await company();
  const id = (await upload(who, await textPdf(2))).json.data.id;
  const other = worker('node-b');
  assert.equal(await other.claim(), null);
  await other.tick();
  assert.equal((await m.ExtractionJob.findById(id).lean())!.status, 'QUEUED');
  assert.equal((await finish(who, id)).status, 'COMPLETED');
});

test('a job from before drafts existed still honours its stored expiry (410)', async () => {
  const who = await company();
  const job = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
  const stored = (await m.ExtractionJob.findById(job.id).lean())!;
  assert.equal(stored.resultExpiresAt, null, 'a new draft has no expiry');
  // Only the result's expiry is moved: the API must refuse it although the record still exists.
  // (purgeAt is left alone so MongoDB's TTL monitor doesn't delete the record during later tests.)
  await m.ExtractionJob.updateOne({ _id: job.id }, { $set: { resultExpiresAt: new Date(Date.now() - 1000) } });
  const late = await call(who, 'GET', `/${job.id}`);
  assert.equal(late.status, 410);
  assert.equal(late.json.code, 'RESULT_EXPIRED');
  assert.equal(late.json.data, undefined, 'no result data');
  await worker().sweepDeadlines();
  assert.equal((await m.ExtractionJob.findById(job.id).lean())!.result, null, 'result blanked by the sweep');
  await worker().sweepLocal();
  assert.ok(!storedFiles().includes(`${stored.storage.documentKey}.pdf`), 'the kept PDF of the expired result is deleted');
});

test('only the creator can see a job: other companies and colleagues get 404', async () => {
  const owner = await company();
  const id = (await upload(owner, await textPdf(2))).json.data.id;
  const outsider = await company();
  const mate = await colleague(owner);
  for (const who of [outsider, mate]) {
    assert.equal((await call(who, 'GET', `/${id}`)).status, 404);
    assert.equal((await call(who, 'POST', `/${id}/cancel`)).status, 404);
  }
  // A wrong X-Tenant-Id for the token is refused by the existing tab check.
  const wrongTab = await fetch(`${base}/api/v1/app/policy-extractions/${id}`, { headers: { Authorization: `Bearer ${owner.token}`, 'X-Tenant-Id': outsider.tid } });
  assert.equal(wrongTab.status, 409);
  assert.equal((await call(owner, 'GET', `/${id}`)).status, 200);
  await finish(owner, id);
});

test('a viewer (no policies.create) cannot upload; a blocked company is refused', async () => {
  const who = await company();
  const viewer = await colleague(who);
  await m.Membership.updateOne({ userId: viewer.userId, tenantId: who.tenantId }, { $set: { role: 'viewer' } });
  const v = await upload(viewer, await textPdf(1));
  assert.equal(v.status, 403);
  await m.Tenant.updateOne({ _id: who.tenantId }, { $set: { 'lifecycle.trialEndsAt': new Date(Date.now() - 1000) } });
  const blocked = await upload(who, await textPdf(1));
  assert.equal(blocked.status, 402);
  assert.equal(blocked.json.code, 'TRIAL_EXPIRED');
});

test('CORS: the browser preflight for an upload from the client app allows the Idempotency-Key header', async () => {
  // Regression: browsers refused uploads because Idempotency-Key was not an allowed header.
  const res = await fetch(`${base}/api/v1/app/policy-extractions`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:3003', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key,x-tenant-id' },
  });
  assert.ok(res.status === 204 || res.status === 200, `preflight status ${res.status}`);
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:3003');
  const allowed = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
  for (const h of ['authorization', 'content-type', 'idempotency-key', 'x-tenant-id']) assert.ok(allowed.includes(h), `${h} allowed`);
});

test('type detection and form fields: Health fields only, synonyms normalised, wrong values left empty', async () => {
  const who = await company();
  mock.next.push({
    kind: 'json',
    content: {
      detected_insurance_type: 'health',
      customer_name: 'Sample Holder',
      customer_mobile: 'XXXXXX5365',
      insurance_company_name: 'Sample Health Insurance Ltd',
      policy_number: 'SAMPLE-0001',
      payment_mode: 'Single Premium',
      customer_payment_mode: 'NEFT',
      plan_type: 'Transfer',
      policy_term: 150,
      policy_start_date: '2025-09-05',
      policy_end_date: '05/09/2026',
      health_cover_type: 'Floater',
      insured_persons: [
        { name: 'Holder One', gender: 'M', date_of_birth: '1971-11-15', age: '54', relationship: 'Self' },
        { name: 'Holder Two', gender: 'Third Gender', date_of_birth: '15/10/1977', age: 500, relationship: 'Spouse', extra: 'dropped' },
        { name: '', relationship: 'Son' },
        'not an object',
      ],
      addons: 'Claim Protector',
      class_of_vehicle: 'Private Car',
      total_premium: '35,116',
      _source_pages: { customer_name: 1, health_cover_type: 2 },
    },
  });
  const job = await finish(who, (await upload(who, await textPdf(3))).json.data.id);
  assert.equal(job.status, 'COMPLETED', JSON.stringify(job.error));
  assert.equal(job.insuranceType, 'Health', 'case-insensitive detected type');
  const d = job.result.ai_data;
  assert.equal(d.payment_mode, 'Single');
  assert.equal(d.customer_payment_mode, 'Online');
  assert.equal(d.plan_type, null, 'not one of Fresh / Renewal / Port');
  assert.equal(d.policy_term, null, 'outside 1-100 years');
  assert.equal(d.total_premium, 35116);
  assert.equal(d.health_cover_type, 'Floater');
  assert.deepEqual(d.insured_persons, [
    { name: 'Holder One', gender: 'Male', date_of_birth: '1971-11-15', age: 54, relationship: 'Self' },
    { name: 'Holder Two', gender: 'Other', date_of_birth: null, age: null, relationship: 'Spouse' },
  ], 'item fields only; bad date / age emptied; nameless and non-object items dropped');
  assert.deepEqual(d.addons, [], 'not a list');
  assert.ok(job.result.warnings.some((x: string) => x.startsWith('addons was not a list')));
  assert.ok(!('class_of_vehicle' in d) && !('maturity_amount' in d), 'only Health fields are kept');
  const w: string[] = job.result.warnings;
  assert.ok(w.some((x) => x.includes('masked')));
  assert.ok(w.some((x) => x.startsWith('plan type "Transfer" is not one of')));
  assert.ok(w.some((x) => x.startsWith('policy term (150)')));
  assert.ok(w.some((x) => x.startsWith('policy end date is not a full date')));
  assert.deepEqual(job.result.sourcePages, { customer_name: 1, health_cover_type: 2 });
});

test('type not recognised: common fields only, with a warning', async () => {
  const who = await company();
  mock.detect = 'Pet';
  const job = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
  assert.equal(job.status, 'COMPLETED');
  assert.equal(job.insuranceType, null);
  assert.ok('policy_number' in job.result.ai_data && !('other_policy_type' in job.result.ai_data));
  assert.ok(job.result.warnings.some((x: string) => x.includes('could not be determined')));
});

// =================================================================================================
// Policy form workflow (FRD 8.2): prefill, matching, saving a real policy with its PDF attached
// =================================================================================================

/** Sets a policy's stored status to Cancelled, wherever the company's data lives (an older record). */
const cancelInDatabase = async (policyId: string) => {
  const client = mongoose.connection.getClient();
  const { databases } = await client.db().admin().listDatabases();
  let updated = 0;
  for (const d of databases) updated += (await client.db(d.name).collection('policies').updateOne({ _id: new Types.ObjectId(policyId) }, { $set: { status: 'Cancelled' } })).modifiedCount;
  assert.equal(updated, 1);
};
const app = async (who: Who, method: string, p: string, body?: unknown) => {
  const res = await fetch(`${base}/api/v1/app${p}`, { method, headers: { Authorization: `Bearer ${who.token}`, 'X-Tenant-Id': who.tid, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, json: type.includes('json') ? ((await res.json()) as { data?: any; code?: string; errors?: any }) : { data: Buffer.from(await res.arrayBuffer()) as any, code: undefined } };
};
const HEALTH = {
  detected_insurance_type: 'Health',
  customer_name: 'Mr Sample Holder',
  customer_mobile: 'XXXXXXXX5365',
  customer_email: 'holder@example.com',
  customer_address: '12 Sample Road, Ahmedabad',
  insurance_company_name: 'CARE HEALTH INSURANCE LIMITED',
  plan_name: 'Care Supreme',
  policy_type: 'Individual',
  policy_number: '58460089',
  plan_type: 'New',
  payment_mode: 'Single Premium',
  customer_payment_mode: 'NEFT',
  policy_login_date: null,
  policy_start_date: '2025-09-05',
  policy_end_date: '2026-09-04',
  policy_term: 1,
  sum_assured: 1000000,
  net_premium: 29759.57,
  gst_amount: 5356.43,
  gst_percent: 18,
  total_premium: 35116,
  health_cover_type: 'Single',
  insured_persons: [{ name: 'Sample Holder', gender: 'Male', date_of_birth: '1965-09-19', age: 59, relationship: 'MEMBER' }],
  _source_pages: { customer_name: 1, policy_number: 2, total_premium: 5 },
};
/** Reads a PDF whose AI reply is `reply`; returns the completed job with its prefilled form. */
const readWith = async (who: Who, reply: Record<string, unknown>, pdf?: Buffer) => {
  mock.next.push({ kind: 'json', content: reply });
  const id = (await upload(who, pdf ?? (await textPdf(3)))).json.data.id;
  await finish(who, id);
  return (await call(who, 'GET', `/${id}`)).json.data;
};
const newCustomer = async (who: Who, over: Record<string, unknown> = {}) =>
  (await app(who, 'POST', '/customers', { name: 'Sample Holder', email: `c${++seq}@example.com`, phone: `98${String(10_000_000 + seq).slice(-8)}`, ...over })).json.data;
const policyBody = (job: any, customerId: string, over: Record<string, unknown> = {}) => {
  const p = job.form.prefill;
  return {
    policyNumber: p.policyNumber,
    customerId,
    type: p.type,
    insurer: p.insurer,
    planName: p.planName || undefined,
    ...(p.insuranceCompanyId ? { insuranceCompanyId: p.insuranceCompanyId } : {}),
    ...(p.companyPlanId ? { companyPlanId: p.companyPlanId } : {}),
    sumInsuredPaise: Math.round((p.sumInsured || 1) * 100),
    premiumPaise: Math.round((p.premium || 1) * 100),
    premiumFrequency: p.premiumFrequency || 'Yearly',
    startDate: p.startDate,
    endDate: p.endDate,
    ...(p.planType ? { planType: p.planType } : {}),
    ...(p.policyTermYears ? { policyTermYears: p.policyTermYears } : {}),
    ...(p.netPremium ? { netPremiumPaise: Math.round(p.netPremium * 100) } : {}),
    ...(p.gstAmount ? { gstPaise: Math.round(p.gstAmount * 100) } : {}),
    ...(p.customerPaymentMode ? { customerPaymentMode: p.customerPaymentMode } : {}),
    details: p.details,
    extractionJobId: job.id,
    ...over,
  };
};

test('policy form (Health): FRD fields prefilled with statuses; Cover Type kept apart from Insurance Type', async () => {
  const who = await company();
  const job = await readWith(who, HEALTH);
  const { prefill, fields } = job.form;
  assert.equal(job.insuranceType, 'Health');
  assert.equal(prefill.type, 'Health');
  assert.equal(prefill.details.health_cover_type, 'Single', 'cover type is a detail, not the insurance type');
  assert.equal(prefill.premiumFrequency, 'Single');
  assert.equal(prefill.customerPaymentMode, 'Online', 'how the customer paid, separate from the frequency');
  assert.equal(fields.customerPaymentMode.original, 'NEFT');
  assert.equal(prefill.planType, 'Fresh');
  assert.equal(fields.planType.status, 'FOUND', 'a known wording is not a warning');
  assert.equal(fields.planType.original, 'New', 'the printed wording is still shown');
  assert.equal(fields.premiumFrequency.status, 'FOUND', '"Single Premium" -> Single');
  assert.equal(prefill.customerMobile, 'XXXXXXXX5365', 'masked mobile kept as printed');
  assert.equal(fields.customerMobile.status, 'MASKED');
  assert.equal(fields.loginDate.status, 'NOT_FOUND', 'no labelled login date');
  for (const k of ['premiumTermYears', 'premiumEndDate', 'maturityAmount', 'odPremium', 'tpPremium']) assert.equal(fields[k].status, 'NOT_APPLICABLE', k);
  assert.equal(prefill.endDate, '2026-09-04');
  assert.equal(fields.endDate.status, 'FOUND', 'printed end date matches start + 1 year - 1 day');
  assert.equal(fields.premium.status, 'FOUND', 'net + GST = printed total');
  assert.equal(fields.policyNumber.page, 2);
  assert.equal(prefill.notes, '', 'notes are never invented');
  assert.ok(job.documentAvailable);
  assert.ok(mock.requests.at(-1)!.prompt.includes('ONLY a date explicitly labelled as the login date'));
});

test('policy form: dates calculated only when not printed (marked), printed differences and total mismatches flagged', async () => {
  const who = await company();
  const life = await readWith(who, { detected_insurance_type: 'Life', customer_name: 'A', policy_number: 'LIFE-1', policy_start_date: '2024-02-29', policy_term: 20, policy_premium_term: 10, sum_assured: 500000, net_premium: 10000, gst_amount: 450, total_premium: 11000, maturity_amount: 900000 });
  const f = life.form;
  assert.equal(f.prefill.endDate, '2044-02-28', 'start + 20 years - 1 day (29 Feb -> 29 Feb 2044 - 1 day)');
  assert.equal(f.fields.endDate.status, 'NEEDS_REVIEW');
  assert.match(f.fields.endDate.note, /calculated/);
  assert.equal(f.prefill.premiumEndDate, '2034-02-27', '29 Feb 2034 does not exist: 28 Feb - 1 day');
  assert.equal(f.fields.premiumEndDate.status, 'NEEDS_REVIEW');
  assert.equal(f.prefill.maturityAmount, 900000);
  assert.equal(f.fields.premium.status, 'NEEDS_REVIEW', '10000 + 450 != 11000');
  assert.equal(f.prefill.premium, 11000, 'printed total kept');
  const other = await readWith(who, { ...HEALTH, policy_end_date: '2026-12-31' });
  assert.equal(other.form.prefill.endDate, '2026-12-31', 'printed date kept');
  assert.match(other.form.fields.endDate.note, /differs/);
  const derived = await readWith(who, { ...HEALTH, policy_term: null });
  assert.equal(derived.form.prefill.policyTermYears, 1, 'term from printed start and end');
  assert.equal(derived.form.fields.policyTermYears.status, 'NEEDS_REVIEW');
  const range = await readWith(who, { ...HEALTH, policy_term: 120 });
  assert.equal(range.form.fields.policyTermYears.status, 'NEEDS_REVIEW', 'outside 1-100: needs review');
});

test('policy form (Motor): OD and TP kept separate; IDV used as sum assured (marked); total checked with OD + TP', async () => {
  const who = await company();
  const job = await readWith(who, { detected_insurance_type: 'Motor', customer_name: 'M', policy_number: 'MOT-1', policy_start_date: '2026-01-01', policy_end_date: '2026-12-31', own_damage_premium: 4000, tp_premium: 2000, gst_amount: 1080, total_premium: 7080, vehicle_value_idv: 350000, registration_number: 'GJ01AB1234', make_model_variant: 'Sample Car LX' });
  const { prefill, fields } = job.form;
  assert.equal(prefill.odPremium, 4000);
  assert.equal(prefill.tpPremium, 2000);
  assert.equal(prefill.sumInsured, 350000);
  assert.equal(fields.sumInsured.status, 'NEEDS_REVIEW');
  assert.equal(fields.premium.status, 'FOUND', '4000 + 2000 + 1080 = 7080');
  assert.equal(prefill.details.registration_number, 'GJ01AB1234');
  assert.equal(fields.maturityAmount.status, 'NOT_APPLICABLE');
});

test('matching: insurance company and plan matched to the company list; existing customer suggested, never assigned', async () => {
  const who = await company();
  const care = (await app(who, 'POST', '/insurers', { name: 'Care Health Insurance Ltd.' })).json.data;
  assert.equal((await app(who, 'POST', '/insurers', { name: 'CARE HEALTH INSURANCE' })).status, 409, 'no duplicate company');
  const plan = (await app(who, 'POST', `/insurers/${care.id}/plans`, { name: 'Care Supreme' })).json.data;
  const existing = await newCustomer(who, { name: 'Sample Holder', email: 'holder@example.com' });
  const job = await readWith(who, HEALTH);
  const { prefill, matches, fields } = job.form;
  assert.equal(matches.insurer.matchedId, care.id);
  assert.equal(prefill.insuranceCompanyId, care.id);
  assert.equal(matches.plan.matchedId, plan.id);
  assert.equal(prefill.companyPlanId, plan.id);
  assert.equal(fields.insurer.status, 'FOUND');
  assert.deepEqual(matches.customers.map((c: any) => c.id), [existing._id ?? existing.id]);
  assert.ok(matches.customers[0].reasons.includes('same email') && matches.customers[0].reasons.includes('same name'));
  assert.equal(prefill.customerId, undefined, 'no customer is chosen for the user');

  const unknown = await readWith(who, { ...HEALTH, insurance_company_name: 'Unknown Assurance Co' });
  assert.equal(unknown.form.matches.insurer.matchedId, null);
  assert.equal(unknown.form.prefill.insuranceCompanyId, '');
  assert.equal(unknown.form.prefill.newInsuranceCompany, 'Unknown Assurance Co', 'proposed as a new company, added on save');
  assert.match(unknown.form.fields.insurer.note, /when you save/);
  const similar = await readWith(who, { ...HEALTH, insurance_company_name: 'Care Insurance' });
  assert.equal(similar.form.fields.insurer.status, 'NEEDS_REVIEW', 'a similar name is shown for the user to decide');
  assert.deepEqual(similar.form.matches.insurer.candidates.map((c: any) => c.id), [care.id]);
  assert.equal((await app(who, 'GET', '/insurers')).json.data.length, 1, 'nothing created just by reading');
});

test('save: a real policy is created from the form, with its full PDF attached; shown in lists; no extra AI credit', async () => {
  const who = await company();
  const care = (await app(who, 'POST', '/insurers', { name: 'Care Health Insurance' })).json.data;
  const plan = (await app(who, 'POST', `/insurers/${care.id}/plans`, { name: 'Care Supreme' })).json.data;
  const original = await textPdf(15); // the full 15-page PDF is attached, though only 12 pages were read
  const job = await readWith(who, HEALTH, original);
  const customer = await newCustomer(who);
  const credits = await creditsUsed(who);
  const saved = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { customerPaymentMode: 'Online', planType: 'Fresh', notes: 'Checked against the PDF' }));
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const policy = saved.json.data;
  assert.equal(String(policy.insuranceCompanyId), care.id);
  assert.equal(String(policy.companyPlanId), plan.id);
  assert.equal(policy.insurer, 'Care Health Insurance');
  assert.equal(policy.customerPaymentMode, 'Online');
  assert.equal(policy.premiumFrequency, 'Single');
  assert.equal(policy.details.health_cover_type, 'Single');
  assert.equal(policy.documents.length, 1);
  assert.equal(policy.documents[0].pages, 15);
  assert.equal(await creditsUsed(who), credits, 'saving costs no AI credit');
  const file = await app(who, 'GET', `/policies/${policy._id}/documents/${policy.documents[0].documentId}`);
  assert.equal(file.status, 200);
  assert.ok(Buffer.compare(file.json.data as Buffer, original) === 0, 'the attached file is the uploaded PDF');
  const list = (await app(who, 'GET', '/policies')).json.data;
  const rows = list.policies ?? list.items ?? list;
  assert.ok(rows.some((p: any) => p._id === policy._id), 'in All Policies');
  const forCustomer = (await app(who, 'GET', `/policies?customerId=${customer._id ?? customer.id}`)).json.data;
  assert.ok((forCustomer.policies ?? forCustomer.items ?? forCustomer).some((p: any) => p._id === policy._id), 'on the customer');
  const after = (await call(who, 'GET', `/${job.id}`)).json.data;
  assert.equal(after.savedPolicyId, policy._id);
  assert.equal(after.form, null);
  assert.deepEqual(await leftovers(), [], 'the temporary PDF copy is gone');
  const again = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { policyNumber: 'OTHER-123' }));
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'ALREADY_SAVED');
});

test('save: double click creates one policy; a failed save keeps the extraction for a retry (no new credit)', async () => {
  const who = await company();
  const job = await readWith(who, HEALTH);
  const customer = await newCustomer(who);
  const cid = customer._id ?? customer.id;
  const both = await Promise.all([app(who, 'POST', '/policies', policyBody(job, cid)), app(who, 'POST', '/policies', policyBody(job, cid))]);
  assert.deepEqual(both.map((b) => b.status).sort(), [201, 409]);

  // Failing save (the policy number is taken): nothing saved, the extraction stays usable.
  const second = await readWith(who, HEALTH);
  const credits = await creditsUsed(who);
  const clash = await app(who, 'POST', '/policies', policyBody(second, cid));
  assert.equal(clash.status, 409);
  assert.equal(clash.json.code, 'DUPLICATE');
  const still = (await call(who, 'GET', `/${second.id}`)).json.data;
  assert.equal(still.savedPolicyId, null);
  assert.ok(still.documentAvailable && still.form, 'form and PDF kept for the retry');
  const retry = await app(who, 'POST', '/policies', policyBody(second, cid, { policyNumber: '58460089-B' }));
  assert.equal(retry.status, 201, JSON.stringify(retry.json));
  assert.equal(retry.json.data.documents.length, 1);
  assert.equal(await creditsUsed(who), credits, 'no new AI credit for the retry');
  // A plan of another insurance company is refused.
  const a = (await app(who, 'POST', '/insurers', { name: 'Alpha General' })).json.data;
  const b = (await app(who, 'POST', '/insurers', { name: 'Beta General' })).json.data;
  const bPlan = (await app(who, 'POST', `/insurers/${b.id}/plans`, { name: 'Beta Shield' })).json.data;
  const third = await readWith(who, HEALTH);
  const wrongPlan = await app(who, 'POST', '/policies', policyBody(third, cid, { policyNumber: 'P-3', insuranceCompanyId: a.id, companyPlanId: bPlan.id }));
  assert.equal(wrongPlan.json.code, 'PLAN_NOT_FOUND');
  assert.equal((await call(who, 'GET', `/${third.id}`)).json.data.savedPolicyId, null, 'still not saved');
});

test('isolation: other companies and colleagues cannot save from this user’s extraction or download documents', async () => {
  const owner = await company();
  const job = await readWith(owner, HEALTH);
  const customer = await newCustomer(owner);
  const cid = customer._id ?? customer.id;
  const saved = (await app(owner, 'POST', '/policies', policyBody(job, cid))).json.data;
  const other = await company();
  const otherCustomer = await newCustomer(other);
  const job2 = await readWith(owner, { ...HEALTH, policy_number: 'X-2' });
  const steal = await app(other, 'POST', '/policies', policyBody(job2, otherCustomer._id ?? otherCustomer.id));
  assert.equal(steal.status, 404, 'extraction of another company');
  const download = await app(other, 'GET', `/policies/${saved._id}/documents/${saved.documents[0].documentId}`);
  assert.equal(download.status, 404);
  const mate = await colleague(owner);
  assert.equal((await app(mate, 'POST', '/policies', policyBody(job2, cid))).status, 404, 'only the user who uploaded it');
});

test('multiple PDFs: separate jobs, separate forms, separate policies, each with its own PDF', async () => {
  const who = await company();
  const customer = await newCustomer(who);
  const cid = customer._id ?? customer.id;
  mock.next.push({ kind: 'json', content: { ...HEALTH, customer_name: 'Holder A', policy_number: 'A-100' } }, { kind: 'json', content: { ...HEALTH, detected_insurance_type: 'Motor', customer_name: 'Holder B', policy_number: 'B-200', own_damage_premium: 1, tp_premium: 1 } });
  const idA = (await upload(who, await textPdf(2), { name: 'a.pdf' })).json.data.id;
  await finish(who, idA);
  const idB = (await upload(who, await textPdf(5), { name: 'b.pdf' })).json.data.id;
  await finish(who, idB);
  const A = (await call(who, 'GET', `/${idA}`)).json.data;
  const B = (await call(who, 'GET', `/${idB}`)).json.data;
  assert.equal(A.form.prefill.customerName, 'Holder A');
  assert.equal(B.form.prefill.customerName, 'Holder B');
  assert.equal(A.insuranceType, 'Health');
  assert.equal(B.insuranceType, 'Motor');
  const pA = (await app(who, 'POST', '/policies', policyBody(A, cid))).json.data;
  const pB = (await app(who, 'POST', '/policies', policyBody(B, cid))).json.data;
  assert.equal(pA.documents[0].fileName, 'a.pdf');
  assert.equal(pB.documents[0].fileName, 'b.pdf');
  assert.equal(pA.documents[0].pages, 2);
  assert.equal(pB.documents[0].pages, 5);
  assert.notEqual(pA.documents[0].sha256, pB.documents[0].sha256);
});

test('expired older result: no save; its kept PDF is deleted', async () => {
  const who = await company();
  const job = await readWith(who, HEALTH);
  await m.ExtractionJob.updateOne({ _id: job.id }, { $set: { resultExpiresAt: new Date(Date.now() - 1000) } });
  const customer = await newCustomer(who);
  const late = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id));
  assert.equal(late.status, 410);
  assert.equal(late.json.code, 'RESULT_EXPIRED');
  await worker().sweepLocal();
  assert.deepEqual(await leftovers(), []);
});

// Replies shaped like the AI's reading of two real sample policies (names and numbers anonymised):
// a Care Health "Care Supreme" policy ported from another insurer, and an ICICI Lombard "Elevate"
// family floater with stamp duty in the total.
const CARE_SAMPLE = {
  detected_insurance_type: 'Health',
  customer_name: 'Mr Sample Holder',
  customer_mobile: 'XXXXXX5365',
  customer_email: 'DXXXXXX2@GMAIL.COM',
  customer_address: 'Sample Park, Near Sample Hall, Anand 388001, Gujarat',
  insurance_company_name: 'Care Health Insurance Limited',
  plan_name: 'Care Supreme',
  policy_type: null,
  policy_number: '50000001',
  plan_type: null,
  payment_mode: 'Single Premium',
  customer_payment_mode: 'IPG',
  policy_login_date: null,
  policy_start_date: '2025-09-05',
  policy_end_date: '2026-09-04',
  policy_term: null,
  sum_assured: 1000000,
  net_premium: 29759.57,
  base_premium: 26641.13,
  addon_premium: null,
  gst_amount: 5356.72,
  cgst_amount: 2678.36,
  sgst_amount: 2678.36,
  igst_amount: 0,
  gst_percent: null,
  stamp_duty: null,
  total_premium: 35116,
  previous_insurer: 'Niva Bupa Health Ins.Co Ltd.',
  previous_policy_number: '34000000000000',
  health_cover_type: 'Individual',
  issue_date: '2025-09-07',
  policyholder_date_of_birth: '1965-09-19',
  policyholder_gender: 'Male',
  nominee_name: 'SAMPLE NOMINEE',
  nominee_relationship: 'Son',
  intermediary_name: 'Sample Insurance Broking Pvt Ltd',
  intermediary_code: '20000001',
  intermediary_phone: '+91-9000000001',
  tpa_name: null,
  insured_persons: [{ name: 'Sample Holder', gender: null, date_of_birth: '1965-09-19', age: 59, relationship: 'MEMBER' }],
  addons: [
    { name: 'Care Shield', premium: null },
    { name: 'Care OPD', premium: 608 },
  ],
  _source_pages: { customer_name: 1, policy_number: 2, total_premium: 5, previous_insurer: 3, cgst_amount: 2, insured_persons: 2, addons: 2 },
};
const ICICI_SAMPLE = {
  detected_insurance_type: 'Health',
  customer_name: 'Sample Floater Holder',
  customer_mobile: '98******05',
  customer_email: 'ka***************@gmail.com',
  customer_address: 'V-54 Sample Vihar, West Delhi, Delhi - 110059',
  insurance_company_name: 'ICICI LOMBARD GENERAL INSURANCE CO LTD',
  plan_name: 'ELEVATE',
  policy_type: 'Elevate_2A+2K_1_Year',
  policy_number: '100000000001',
  plan_type: null,
  payment_mode: 'Single',
  customer_payment_mode: null,
  policy_start_date: '2026-02-06',
  policy_end_date: '2027-02-05',
  policy_term: 1,
  sum_assured: 1000000,
  net_premium: 36040,
  gst_amount: 0,
  stamp_duty: 1,
  total_premium: 36041,
  health_cover_type: 'FLOATER',
  issue_date: null,
  nominee_name: 'SAMPLE SPOUSE',
  nominee_relationship: 'Spouse',
  intermediary_name: 'SAMPLE INSURANCE MARKETING LLP',
  intermediary_code: 'IMF000001',
  intermediary_phone: '9000000002',
  insured_persons: [
    { name: 'Sample A', gender: 'Male', date_of_birth: '1971-11-15', age: 54, relationship: 'Self' },
    { name: 'Sample B', gender: 'Female', date_of_birth: '1977-10-15', age: 48, relationship: 'Spouse' },
    { name: 'Sample C', gender: 'Female', date_of_birth: '2000-01-05', age: 26, relationship: 'Daughter' },
    { name: 'Sample D', gender: 'Third Gender', date_of_birth: '2004-08-17', age: 21, relationship: 'Son' },
  ],
  addons: [{ name: 'Claim Protector' }, { name: '2 - Hour Hospitalization' }],
  _source_pages: { policy_number: 3, total_premium: 3 },
};

test('sample Care Health PDF: ported policy, masked email, CGST + SGST, rounded total; company and plan added on save', async () => {
  const who = await company();
  const job = await readWith(who, CARE_SAMPLE);
  const { prefill, fields, matches } = job.form;
  assert.ok(mock.requests.at(-1)!.prompt.includes('previous_insurer'), 'the prompt asks for the previous insurer');
  assert.equal(prefill.planType, 'Port', 'previous insurer printed -> ported');
  assert.equal(fields.planType.status, 'NEEDS_REVIEW');
  assert.match(fields.planType.note, /ported/);
  assert.equal(prefill.customerEmail, '', 'masked email is not prefilled');
  assert.equal(fields.customerEmail.status, 'MASKED');
  assert.equal(fields.customerEmail.original, 'DXXXXXX2@GMAIL.COM');
  assert.equal(prefill.customerMobile, 'XXXXXX5365', 'kept as printed, marked masked');
  assert.equal(prefill.customerPaymentMode, 'Online', 'IPG = online payment gateway');
  assert.equal(fields.customerPaymentMode.status, 'FOUND');
  assert.equal(prefill.gstAmount, 5356.72);
  assert.equal(fields.gstAmount.status, 'FOUND', 'CGST + SGST agree with the printed GST');
  assert.equal(fields.premium.status, 'FOUND', '29,759.57 + 5,356.72 = 35,116.29, printed total rounded to 35,116');
  assert.equal(prefill.policyTermYears, 1, 'from the printed dates');
  assert.equal(prefill.details.health_cover_type, 'Single', '"Individual" cover');
  assert.equal(prefill.details.previous_insurer, 'Niva Bupa Health Ins.Co Ltd.');
  assert.equal(prefill.details.cgst_amount, undefined, 'GST parts are not separate details');
  assert.equal(prefill.issueDate, '2025-09-07', 'issue date kept apart from the start date');
  assert.equal(prefill.customerDateOfBirth, '1965-09-19');
  assert.equal(prefill.customerGender, 'Male');
  assert.equal(prefill.nomineeName, 'SAMPLE NOMINEE');
  assert.equal(prefill.nomineeRelationship, 'Son');
  assert.equal(prefill.intermediaryName, 'Sample Insurance Broking Pvt Ltd');
  assert.equal(prefill.intermediaryCode, '20000001');
  assert.equal(fields.tpaName.status, 'NOT_FOUND');
  assert.deepEqual(prefill.insuredPersons, [{ name: 'Sample Holder', gender: '', dateOfBirth: '1965-09-19', age: 59, relationship: 'MEMBER' }]);
  assert.equal(fields.insuredPersons.page, 2);
  assert.deepEqual(prefill.addons, [{ name: 'Care Shield', premium: '' }, { name: 'Care OPD', premium: 608 }]);
  assert.match(fields.addons.note, /already part of the net premium/);
  assert.equal(prefill.basePremium, 26641.13, 'the plan premium line (Care Supreme)');
  assert.equal(prefill.addonPremium, 3118.44, 'add-ons and optional covers = net - plan premium');
  assert.equal(fields.addonPremium.status, 'FOUND');
  assert.match(fields.addonPremium.note, /Net premium - plan premium/);
  assert.equal(fields.premium.status, 'FOUND', 'add-ons are part of the net premium: total = net + GST');
  assert.equal(prefill.customerPaymentPrinted, 'IPG', 'the payment method as printed');
  for (const k of ['nominee_name', 'intermediary_name', 'issue_date', 'insured_persons', 'addons']) assert.equal(prefill.details[k], undefined, `${k} is a form field, not a detail`);
  assert.equal(matches.insurer.matchedId, null);
  assert.equal(prefill.newInsuranceCompany, 'Care Health Insurance Limited');
  assert.equal(prefill.newCompanyPlan, 'Care Supreme');
  assert.equal(fields.insurer.status, 'FOUND');
  assert.match(fields.insurer.note, /added to your list .* when you save/);
  assert.equal((await app(who, 'GET', '/insurers')).json.data.length, 0, 'nothing is added just by reading');

  // GST printed only as CGST + SGST: worked out by the backend, marked.
  const parts = await readWith(who, { ...CARE_SAMPLE, gst_amount: null });
  assert.equal(parts.form.prefill.gstAmount, 5356.72);
  assert.equal(parts.form.fields.gstAmount.status, 'NEEDS_REVIEW');
  assert.equal(parts.form.fields.premium.status, 'FOUND');

  // Save: the company and plan from the PDF are added to the list and used by the policy.
  const customer = await newCustomer(who, { name: 'Sample Holder' });
  const body = policyBody(job, customer._id ?? customer.id, {
    planType: 'Port',
    newInsuranceCompany: prefill.newInsuranceCompany,
    newCompanyPlan: prefill.newCompanyPlan,
    issueDate: prefill.issueDate,
    insuredPersons: [{ name: 'Sample Holder', gender: 'Male', dateOfBirth: '1965-09-19', age: 59, relationship: 'MEMBER' }],
    addons: [{ name: 'Care Shield', premiumPaise: null }, { name: 'Care OPD', premiumPaise: 60800 }],
    nominee: { name: prefill.nomineeName, relationship: prefill.nomineeRelationship },
    intermediary: { name: prefill.intermediaryName, code: prefill.intermediaryCode, phone: prefill.intermediaryPhone },
    referenceBy: 'Walk-in',
    commissionPercent: 15,
  });
  const saved = await app(who, 'POST', '/policies', body);
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const policy = saved.json.data;
  assert.equal(policy.planType, 'Port');
  assert.equal(policy.issueDate.slice(0, 10), '2025-09-07');
  assert.equal(policy.insuredPersons.length, 1);
  assert.equal(policy.insuredPersons[0].dateOfBirth.slice(0, 10), '1965-09-19');
  assert.deepEqual(policy.addons, [{ name: 'Care Shield', premiumPaise: null }, { name: 'Care OPD', premiumPaise: 60800 }]);
  assert.equal(policy.nominee.name, 'SAMPLE NOMINEE');
  assert.equal(policy.intermediary.code, '20000001');
  assert.equal(policy.referenceBy, 'Walk-in');
  assert.equal(policy.commissionPercent, 15);
  assert.equal(policy.insurer, 'Care Health Insurance Limited');
  assert.equal(policy.planName, 'Care Supreme');
  const list = (await app(who, 'GET', '/insurers')).json.data;
  assert.equal(list.length, 1);
  assert.equal(String(policy.insuranceCompanyId), list[0].id);
  assert.deepEqual(list[0].plans.map((p: any) => p.name), ['Care Supreme']);
  assert.equal(String(policy.companyPlanId), list[0].plans[0].id);

  // The next PDF from the same insurer (written differently) matches the added company: no duplicate.
  const next = await readWith(who, { ...CARE_SAMPLE, policy_number: '50000002', insurance_company_name: 'CARE HEALTH INSURANCE LTD.' });
  assert.equal(next.form.prefill.insuranceCompanyId, list[0].id);
  assert.equal(next.form.prefill.companyPlanId, list[0].plans[0].id);
  assert.equal(next.form.prefill.newInsuranceCompany, '');
  const second = await app(who, 'POST', '/policies', policyBody(next, customer._id ?? customer.id, { planType: 'Port', newInsuranceCompany: 'Care Health Insurance Ltd', newCompanyPlan: 'Care Supreme' }));
  assert.equal(second.status, 201, JSON.stringify(second.json));
  assert.equal((await app(who, 'GET', '/insurers')).json.data.length, 1, 'the same company is reused, never added twice');
});

test('sample ICICI Lombard PDF: floater, stamp duty in the total, product name vs plan variant, matched to a known insurer', async () => {
  const who = await company();
  const icici = (await app(who, 'POST', '/insurers', { name: 'ICICI Lombard' })).json.data;
  assert.equal((await app(who, 'POST', '/insurers', { name: 'ICICI Lombard General Insurance Company Limited' })).status, 409, 'same insurer, written in full');
  const job = await readWith(who, ICICI_SAMPLE);
  const { prefill, fields } = job.form;
  assert.equal(prefill.insuranceCompanyId, icici.id, 'printed full name matches "ICICI Lombard"');
  assert.equal(prefill.newInsuranceCompany, '');
  assert.equal(prefill.newCompanyPlan, 'ELEVATE', 'plan not in the list yet: added on save');
  assert.equal(prefill.details.policy_type, 'Elevate_2A+2K_1_Year', 'the coded variant is kept as a detail');
  assert.equal(prefill.details.health_cover_type, 'Floater');
  assert.equal(prefill.stampDuty, 1);
  assert.equal(fields.premium.status, 'FOUND', '36,040 + GST 0 + stamp duty 1 = 36,041');
  assert.equal(prefill.gstAmount, 0);
  assert.equal(fields.customerEmail.status, 'MASKED');
  assert.equal(fields.customerMobile.status, 'MASKED');
  assert.equal(fields.planType.status, 'NOT_FOUND', 'no portability section: plan type left for the user');
  assert.equal(prefill.insuredPersons.length, 4);
  assert.equal(prefill.insuredPersons[3].gender, 'Other', '"Third Gender"');
  assert.deepEqual(prefill.addons.map((a: any) => a.name), ['Claim Protector', '2 - Hour Hospitalization']);
  assert.equal(fields.addons.note, undefined, 'no premiums printed next to the add-ons');
  assert.equal(fields.issueDate.status, 'NOT_FOUND', 'no labelled issue date: never taken from the start date');
  assert.equal(prefill.intermediaryCode, 'IMF000001');
  const mismatch = await readWith(who, { ...ICICI_SAMPLE, total_premium: 36100 });
  assert.equal(mismatch.form.fields.premium.status, 'NEEDS_REVIEW');
  assert.match(mismatch.form.fields.premium.note, /stamp duty 1/);

  const customer = await newCustomer(who);
  const saved = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { stampDutyPaise: 100, newCompanyPlan: 'ELEVATE', planType: 'Fresh' }));
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  assert.equal(saved.json.data.stampDutyPaise, 100);
  assert.equal(saved.json.data.insurer, 'ICICI Lombard');
  assert.equal(saved.json.data.planName, 'ELEVATE');
});

test('review: the uploaded PDF can be shown beside the form (creator only) until the policy is saved', async () => {
  const who = await company();
  const original = await textPdf(4);
  const job = await readWith(who, HEALTH, original);
  const shown = await app(who, 'GET', `/policy-extractions/${job.id}/document`);
  assert.equal(shown.status, 200);
  assert.ok(Buffer.compare(shown.json.data as Buffer, original) === 0, 'the full uploaded PDF');
  const mate = await colleague(who);
  assert.equal((await app(mate, 'GET', `/policy-extractions/${job.id}/document`)).status, 404, 'not for colleagues');
  const customer = await newCustomer(who);
  assert.equal((await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id))).status, 201);
  assert.equal((await app(who, 'GET', `/policy-extractions/${job.id}/document`)).status, 404, 'after saving it is on the policy instead');
});

test('AI misreads the GST (5,346.72) but CGST + SGST (5,356.72) match the total: corrected, no warning', async () => {
  const who = await company();
  const job = await readWith(who, { ...CARE_SAMPLE, gst_amount: 5346.72 });
  const { prefill, fields } = job.form;
  assert.equal(prefill.gstAmount, 5356.72);
  assert.equal(fields.gstAmount.status, 'FOUND');
  assert.equal(fields.gstAmount.original, '5346.72');
  assert.match(fields.gstAmount.note, /matches the printed total/);
  assert.equal(fields.premium.status, 'FOUND', 'the total now adds up');
  const unclear = await readWith(who, { ...CARE_SAMPLE, gst_amount: 5346.72, total_premium: 36000 });
  assert.equal(unclear.form.fields.gstAmount.status, 'NEEDS_REVIEW', 'neither figure fits the total: the user decides');
});

test('existing customer chosen automatically only on a clear match', async () => {
  const who = await company();
  const byPhone = await newCustomer(who, { name: 'Other Name', phone: '9876545365' });
  const job = await readWith(who, { ...CARE_SAMPLE, customer_mobile: '9876545365' });
  assert.equal(job.form.matches.autoCustomerId, byPhone._id ?? byPhone.id, 'same full mobile');
  const named = await newCustomer(who, { name: 'Sample Masked', phone: '9123405365' });
  await newCustomer(who, { name: 'Sample Masked', phone: '9123400000' });
  const masked = await readWith(who, { ...CARE_SAMPLE, customer_name: 'Mr Sample Masked' });
  assert.equal(masked.form.matches.customers.length, 2, 'both suggested');
  assert.equal(masked.form.matches.autoCustomerId, named._id ?? named.id, 'same name and the number ends in the printed 5365');
  const none = await readWith(who, { ...CARE_SAMPLE, customer_name: 'Mr Nobody Known', customer_mobile: 'XXXXXX1111' });
  assert.equal(none.form.matches.autoCustomerId, null);
});

test('an ended policy is saved as Expired (not refused) and can still be corrected; cancelled ones cannot', async () => {
  const who = await company();
  const job = await readWith(who, { ...CARE_SAMPLE, policy_number: 'OLD-0001', policy_start_date: '2024-09-05', policy_end_date: '2025-09-04' });
  const customer = await newCustomer(who);
  const saved = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { activate: true, newInsuranceCompany: 'Care Health Insurance Limited' }));
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  assert.equal(saved.json.data.status, 'Expired');
  const fixed = await app(who, 'PATCH', `/policies/${saved.json.data._id}`, { tpaName: 'Sample TPA', newInsuranceCompany: 'Niva Bupa Health Insurance', newCompanyPlan: 'ReAssure' });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.json));
  assert.equal(fixed.json.data.tpaName, 'Sample TPA');
  assert.equal(fixed.json.data.insurer, 'Niva Bupa Health Insurance', 'a new company on edit is added to the list too');
  assert.equal(fixed.json.data.planName, 'ReAssure');
  const draft = (await app(who, 'POST', '/policies', policyBody(await readWith(who, { ...CARE_SAMPLE, policy_number: 'CAN-0001' }), customer._id ?? customer.id, { newInsuranceCompany: 'Care Health Insurance Limited' }))).json.data;
  // Marking a policy Cancelled is no longer a user action (phase 2): the request is refused...
  assert.equal((await app(who, 'POST', `/policies/${draft._id}/status`, { status: 'Cancelled' })).status, 400);
  // ...but older records that are Cancelled stay closed for editing.
  await cancelInDatabase(draft._id);
  assert.equal((await app(who, 'PATCH', `/policies/${draft._id}`, { tpaName: 'X' })).json.code, 'POLICY_CLOSED');
});

test('several PDFs are read at the same time, not one after another', async () => {
  const who = await company();
  const started: number[] = [];
  for (let i = 0; i < 3; i++) mock.next.push({ kind: 'delay', ms: 600 });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await upload(who, await textPdf(2))).json.data.id);
  const before = mock.requests.length;
  const t0 = Date.now();
  await worker().tick(); // ONE server (EXTRACTION_CONCURRENCY = 3)
  for (const id of ids) assert.equal((await call(who, 'GET', `/${id}`)).json.data.status, 'COMPLETED');
  const reqs = mock.requests.slice(before);
  for (const r of reqs) started.push(r.at - t0);
  assert.equal(reqs.length, 3);
  assert.ok(Math.max(...started) - Math.min(...started) < 500, `all three AI requests started together (${started.join(', ')} ms)`);
});

test('PDF text keeps its layout: one line per printed line, table columns separated by " | "', async () => {
  const who = await company();
  mock.next.push({ kind: 'json', content: HEALTH });
  const id = (await upload(who, await tablePdf())).json.data.id;
  await finish(who, id);
  const prompt = mock.requests.at(-1)!.prompt.split('TEXT TO PARSE')[1];
  assert.ok(prompt.includes('Goods & Services Tax (GST) | 5,356.72'), 'label and amount on one line');
  assert.ok(prompt.includes('Care Supreme | 26,641.13\nGoods & Services Tax (GST) | 5,356.72\nTotal | 35,116.00'), 'rows in printed order');
  assert.ok(prompt.indexOf('Premium Details') < prompt.indexOf('Care Supreme'), 'top of the page first');
});

test('premium split and payment as printed are saved; My Policies search finds the insured name', async () => {
  const who = await company();
  const job = await readWith(who, { ...CARE_SAMPLE, policy_number: 'SPLIT-0001', customer_name: 'Mr Searchable Holder' });
  const p = job.form.prefill;
  const customer = await newCustomer(who, { name: 'Mr Searchable Holder' });
  const saved = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, {
    newInsuranceCompany: p.newInsuranceCompany,
    basePremiumPaise: Math.round(p.basePremium * 100),
    addonPremiumPaise: Math.round(p.addonPremium * 100),
    customerPaymentPrinted: p.customerPaymentPrinted,
  }));
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  assert.equal(saved.json.data.basePremiumPaise, 2664113);
  assert.equal(saved.json.data.addonPremiumPaise, 311844);
  assert.equal(saved.json.data.netPremiumPaise, 2975957, 'net = plan premium + add-ons');
  assert.equal(saved.json.data.customerPaymentPrinted, 'IPG');
  const found = (await app(who, 'GET', '/policies?search=searchable')).json.data;
  const rows = found.policies ?? found.items ?? found;
  assert.ok(rows.some((r: any) => r._id === saved.json.data._id), 'found by the customer name');
  assert.equal(rows[0].customer.phone, customer.phone, 'list rows carry the mobile');
});

test('dashboard summary: counts, premium, monthly trend, renewals due and latest policies of this workspace only', async () => {
  const who = await company();
  const other = await company();
  const job = await readWith(who, { ...CARE_SAMPLE, policy_number: 'SUM-0001', customer_name: 'Summary Holder' });
  const customer = await newCustomer(who, { name: 'Summary Holder' });
  const soon = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const saved = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { newInsuranceCompany: job.form.prefill.newInsuranceCompany, startDate: new Date(Date.now() - 355 * 86_400_000).toISOString().slice(0, 10), endDate: soon, activate: true }));
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const res = await app(who, 'GET', '/policies/summary');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const s = res.json.data;
  assert.equal(s.totals.policies, 1);
  assert.equal(s.totals.premiumPaise, saved.json.data.premiumPaise);
  assert.equal(s.byType[0].type, 'Health');
  assert.equal(s.monthly.length, 6);
  assert.equal(s.monthly[5].count, 1, 'added this month');
  assert.equal(s.renewalsDue.count, 1);
  assert.equal(s.renewalsDue.policies[0].customer.name, 'Summary Holder');
  assert.equal(s.recent[0].policyNumber, 'SUM-0001');
  const theirs = (await app(other, 'GET', '/policies/summary')).json.data;
  assert.equal(theirs.totals.policies, 0, 'another workspace sees none of it');
});

// ---------- phase 2: agent and family suggestions on the review form ----------

test('review form: the printed agent code matches an Agent Master record (pre-selected); a name only is suggested', async () => {
  const who = await company();
  const agent = (await app(who, 'POST', '/agents', { firstName: 'Ramesh', lastName: 'Patel', agentCode: 'BRK-77', workPhone: '9811100077' })).json.data;
  assert.ok(agent?.userId, 'sub-agent created');
  const byCode = await readWith(who, { ...CARE_SAMPLE, policy_number: 'AGM-0001', intermediary_name: 'R Patel', intermediary_code: 'brk-77', intermediary_phone: null });
  assert.equal(byCode.form.matches.agent.autoAgentId, agent.userId);
  assert.equal(byCode.form.prefill.agentId, agent.userId);
  assert.equal(byCode.form.matches.agent.candidates[0].confidence, 'High');
  assert.equal(byCode.form.prefill.intermediaryCode, 'brk-77', 'the printed value is kept as printed');
  const byName = await readWith(who, { ...CARE_SAMPLE, policy_number: 'AGM-0002', intermediary_name: 'Mr Ramesh Patel', intermediary_code: null, intermediary_phone: null });
  assert.equal(byName.form.matches.agent.autoAgentId, null, 'a similar name is never pre-selected');
  assert.equal(byName.form.prefill.agentId, '');
  assert.equal(byName.form.matches.agent.candidates[0]?.name, 'Ramesh Patel');
  const none = await readWith(who, { ...CARE_SAMPLE, policy_number: 'AGM-0003', intermediary_name: null, intermediary_code: null, intermediary_phone: null });
  assert.deepEqual(none.form.matches.agent.candidates, [], 'missing agent details: nothing suggested, the form still loads');
});

test('review form: a masked mobile and an insured family member suggest the existing family; nothing is linked', async () => {
  const who = await company();
  const father = await newCustomer(who, { name: 'Rajesh Kapadia', phone: '9876549901' });
  const group = (await app(who, 'POST', '/family-groups', { name: "Kapadia's Family", members: [{ name: 'Rajesh Kapadia', relationship: 'Self', customerId: father._id ?? father.id }] })).json.data;
  const job = await readWith(who, {
    ...CARE_SAMPLE,
    policy_number: 'FAMS-0001',
    customer_name: 'Harshit Kapadia',
    customer_mobile: 'XXXXXX9901',
    customer_email: null,
    insured_persons: [{ name: 'Harshit Kapadia', relationship: 'Self' }, { name: 'Rajesh Kapadia', relationship: 'Father' }],
  });
  const [s] = job.form.matches.familyGroups;
  assert.equal(s?.groupId, group._id, 'the household is suggested');
  assert.equal(s.confidence, 'Medium', 'masked digits + an insured member: supporting signals only');
  assert.ok(s.reasons.some((r: { text: string }) => r.text === 'Same last four mobile digits: 9901.'));
  assert.ok(s.reasons.some((r: { text: string }) => /Rajesh Kapadia \(Father on this policy\)/.test(r.text)));
  assert.equal(job.form.fields.customerMobile.status, 'MASKED');
  assert.ok(!job.form.prefill.customerEmail, 'a missing email is fine: the form still loads');
  const after = (await app(who, 'GET', `/family-groups/${group._id}`)).json.data;
  assert.equal(after.policies.length, 0, 'a suggestion never links the policy');
});

// ---------- phase 3: masters and customer intelligence on the review form ----------

test('review form: the printed insurer resolves to its legal insurer and group; the type to the master; a group name only offers choices', async () => {
  const who = await company();
  const job = await readWith(who, { ...CARE_SAMPLE, policy_number: 'MST-0001', insurance_company_name: 'CARE HEALTH INSURANCE LIMITED' });
  const { prefill, matches } = job.form;
  assert.equal(matches.insurer.catalog.insurer.code, 'CARE_HEALTH');
  assert.equal(prefill.catalogInsurerId, matches.insurer.catalog.insurer.id, 'linked when the company is added on save');
  assert.equal(matches.insuranceType.typeCode, 'Health');
  assert.equal(prefill.insuranceTypeCode, 'Health');
  const hdfc = await readWith(who, { ...CARE_SAMPLE, policy_number: 'MST-0002', insurance_company_name: 'HDFC' });
  assert.equal(hdfc.form.matches.insurer.catalog.insurer, null, 'a group name alone is never chosen');
  assert.deepEqual(hdfc.form.matches.insurer.catalog.candidates.map((c: { code: string }) => c.code).sort(), ['HDFC_ERGO', 'HDFC_LIFE']);
  assert.equal(hdfc.form.prefill.catalogInsurerId, '');
  // Saving with the catalogue insurer adds ONE entry linked to it; a later variant of the name reuses it.
  const customer = await newCustomer(who);
  const saved = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { newInsuranceCompany: 'CARE HEALTH INSURANCE LIMITED', catalogInsurerId: prefill.catalogInsurerId }));
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  assert.equal(saved.json.data.insuranceTypeCode, 'Health');
  const again = await readWith(who, { ...CARE_SAMPLE, policy_number: 'MST-0003', insurance_company_name: 'Religare Health Insurance' });
  assert.equal(again.form.prefill.insuranceCompanyId, saved.json.data.insuranceCompanyId, 'an old name of the same legal insurer finds the same entry');
  const list = (await app(who, 'GET', '/insurers')).json.data;
  assert.equal(list.filter((c: { catalog?: { code: string } }) => c.catalog?.code === 'CARE_HEALTH').length, 1);
});

test('review form: customer suggestions show conflicts; insured persons who are customers are listed; Personal Accident is recognised', async () => {
  const who = await company();
  await newCustomer(who, { name: 'Sample Holder', phone: '9876500111', email: 'onfile@example.com' });
  const father = await newCustomer(who, { name: 'Rakesh Holder', phone: '9876500112' });
  const job = await readWith(who, {
    ...CARE_SAMPLE,
    policy_number: 'MST-0004',
    customer_name: 'Sample Holder',
    customer_mobile: 'XXXXXX9999',
    customer_email: 'pdf@example.com',
    insured_persons: [{ name: 'Sample Holder', relationship: 'Self' }, { name: 'Rakesh Holder', relationship: 'Father' }],
  });
  const c = job.form.matches.customers.find((x: { name: string }) => x.name === 'Sample Holder');
  assert.ok(c.conflicts.some((t: string) => /Email on file/.test(t)), 'different email on file');
  assert.ok(c.conflicts.some((t: string) => /masked mobile/.test(t)), 'masked digits do not fit');
  assert.equal(job.form.matches.autoCustomerId, null, 'never chosen automatically with conflicts');
  assert.equal(job.form.matches.insuredCustomers[0].customers[0].id, father._id ?? father.id);
  const pa = await readWith(who, { ...CARE_SAMPLE, policy_number: 'MST-0005', detected_insurance_type: 'Other', policy_category: 'Personal Accident' });
  assert.equal(pa.form.prefill.insuranceTypeCode, 'PersonalAccident');
});

// ---- Persistent drafts: results survive leaving, restarts and time; credits follow the result ----

const draftOf = (id: string) => mongoose.connection.collection('extractiondrafts').findOne({ jobId: new Types.ObjectId(id) });
const putDraft = (who: Who, id: string, values: Record<string, unknown>) => app(who, 'PUT', `/policy-extractions/${id}/draft`, { values });
const listJobs = (who: Who, query = '') => app(who, 'GET', `/policy-extractions${query}`);

test('draft: the result is stored in the agency data before the job is ready, and has no expiry', async () => {
  const who = await company();
  const job = await readWith(who, HEALTH);
  assert.equal(job.lifecycle, 'review_ready');
  assert.deepEqual(job.credit, { charged: true, refunded: false, settled: true });
  const stored = (await m.ExtractionJob.findById(job.id).lean())!;
  assert.equal(stored.result, null, 'the extracted data is not kept on the shared platform job');
  assert.equal(stored.purgeAt, null);
  assert.equal(stored.resultExpiresAt, null);
  const draft = await draftOf(job.id);
  assert.equal(String(draft!.tenantId), who.tid);
  assert.equal(draft!.result.ai_data.customer_name, job.result.ai_data.customer_name);
  assert.deepEqual(await leftovers(), [], 'no temporary file is left');
  const requests = mock.requests.length;
  // A later visit (a new request, after the old 2-hour window) gets the same data without the AI.
  await m.ExtractionJob.updateOne({ _id: job.id }, { $set: { createdAt: new Date(Date.now() - 3 * 86_400_000), finishedAt: new Date(Date.now() - 3 * 86_400_000) } });
  await worker().sweepDeadlines();
  await worker().sweepLocal();
  const again = (await call(who, 'GET', `/${job.id}`)).json.data;
  assert.equal(again.form.prefill.policyNumber, job.form.prefill.policyNumber);
  assert.equal((await app(who, 'GET', `/policy-extractions/${job.id}/document`)).status, 200, 'the PDF is still there');
  assert.equal(mock.requests.length, requests, 'no second AI reading');
});

test('list: filters and counts come from the backend; a retried failure is replaced by its retry', async () => {
  const who = await company();
  const review = await readWith(who, HEALTH);
  mock.next.push({ kind: 'raw', content: 'bad' }, { kind: 'raw', content: 'bad' });
  const failed = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
  const queued = (await upload(who, await textPdf(2))).json.data;
  const all = (await listJobs(who)).json.data;
  assert.deepEqual(all.counts, { active: 1, review: 1, failed: 1, saved: 0 });
  assert.ok(all.jobs.every((j: any) => j.result === null), 'the list never carries extracted data');
  assert.deepEqual((await listJobs(who, '?view=review')).json.data.jobs.map((j: any) => j.id), [review.id]);
  assert.deepEqual((await listJobs(who, '?view=failed')).json.data.jobs.map((j: any) => j.id), [failed.id]);
  assert.deepEqual((await listJobs(who, '?view=active')).json.data.jobs.map((j: any) => j.id), [queued.id]);
  assert.equal((await listJobs(who, '?view=bogus')).status, 400);
  await call(who, 'POST', `/${queued.id}/cancel`);
});

test('review: corrections survive reopening, change no AI data, and cannot touch a saved policy', async () => {
  const who = await company();
  const job = await readWith(who, HEALTH);
  const requests = mock.requests.length;
  const edited = await putDraft(who, job.id, { policyNumber: 'CORRECTED-1', notes: 'Checked' });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.data.lifecycle, 'review_in_progress');
  const reopened = (await call(who, 'GET', `/${job.id}`)).json.data;
  assert.deepEqual(reopened.review, { status: 'IN_PROGRESS', values: { policyNumber: 'CORRECTED-1', notes: 'Checked' } });
  assert.equal(reopened.form.prefill.policyNumber, job.form.prefill.policyNumber, 'what the PDF said is kept apart');
  assert.equal(mock.requests.length, requests);
  assert.equal((await putDraft(who, job.id, { big: 'x'.repeat(250_000) })).status, 400);
  const customer = await newCustomer(who);
  const saved = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { policyNumber: 'CORRECTED-1' }));
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const after = (await call(who, 'GET', `/${job.id}`)).json.data;
  assert.equal(after.lifecycle, 'completed');
  assert.equal(after.review.status, 'SAVED');
  assert.equal(await draftOf(job.id), null, 'the draft is gone once the real policy exists');
  const late = await putDraft(who, job.id, { policyNumber: 'TOO-LATE' });
  assert.equal(late.status, 409);
  assert.equal(late.json.code, 'INVALID_EXTRACTION_TRANSITION');
  const file = await app(who, 'GET', `/policies/${saved.json.data._id}/documents/${saved.json.data.documents[0].documentId}`);
  assert.equal(file.status, 200, 'the stored PDF now belongs to the policy');
  assert.equal((await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { policyNumber: 'SECOND-1' }))).json.code, 'ALREADY_SAVED');
});

test('a failed policy save keeps the draft and its PDF for the next try', async () => {
  const who = await company();
  const job = await readWith(who, HEALTH);
  const customer = await newCustomer(who);
  await app(who, 'POST', '/policies', policyBody(await readWith(who, { ...HEALTH, policy_number: 'TAKEN-1' }), customer._id ?? customer.id, { policyNumber: 'TAKEN-1' }));
  const clash = await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { policyNumber: 'TAKEN-1' }));
  assert.equal(clash.status, 409);
  assert.ok(await draftOf(job.id), 'draft kept');
  assert.equal((await app(who, 'GET', `/policy-extractions/${job.id}/document`)).status, 200, 'PDF kept');
  assert.equal((await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id, { policyNumber: 'FREE-1' }))).status, 201);
});

test('credit: a settled reading is never refunded, even when never saved or deleted', async () => {
  const who = await company();
  const job = await readWith(who, HEALTH);
  assert.equal(await m.refundJob(new Types.ObjectId(job.id), 'TEST'), false);
  assert.equal(await creditsUsed(who), 1);
  assert.equal((await app(who, 'DELETE', `/policy-extractions/${job.id}`)).status, 200);
  assert.equal(await creditsUsed(who), 1, 'deleting a delivered draft does not give the credit back');
  assert.equal((await ledger(job.id)).length, 1);
  assert.equal(await draftOf(job.id), null);
  assert.equal((await call(who, 'GET', `/${job.id}`)).status, 404);
});

test('credit: if the draft cannot be stored, nothing is reported ready and the credit comes back', async () => {
  const who = await company();
  const { setDocumentStore, LocalDocumentStore } = await import('../../src/modules/tenant/policies/policyDocuments.js');
  setDocumentStore({ saveCopy: async () => { throw new Error('disk full'); }, open: async () => null, remove: async () => undefined });
  try {
    const job = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
    assert.equal(job.status, 'FAILED');
    assert.equal(job.error.code, 'DRAFT_SAVE_FAILED');
    assert.deepEqual(job.credit, { charged: true, refunded: true, settled: false });
    assert.equal(job.canRetry, true);
    assert.equal(await creditsUsed(who), 0);
  } finally {
    setDocumentStore(new LocalDocumentStore());
  }
});

test('credit: a refund interrupted by a crash is finished by the sweep, exactly once', async () => {
  const who = await company();
  const id = (await upload(who, await textPdf(2))).json.data.id;
  await m.ExtractionJob.updateOne({ _id: id }, { $set: { status: 'FAILED', stage: 'DONE', error: { code: 'AI_TIMEOUT', message: 'x' }, 'credit.refundDue': true } });
  assert.equal(await creditsUsed(who), 1);
  await worker().sweepDeadlines();
  await worker().sweepDeadlines();
  assert.equal(await creditsUsed(who), 0);
  assert.equal((await ledger(id)).filter((r) => r.kind === 'refund').length, 1);
});

test('retry: a new job and one new credit from the kept file, even with parallel clicks', async () => {
  const who = await company();
  mock.next.push({ kind: 'raw', content: 'bad' }, { kind: 'raw', content: 'bad' });
  const failed = await finish(who, (await upload(who, await textPdf(3))).json.data.id);
  assert.equal(failed.canRetry, true);
  assert.equal(await creditsUsed(who), 0);
  const [a, b] = await Promise.all([call(who, 'POST', `/${failed.id}/retry`), call(who, 'POST', `/${failed.id}/retry`)]);
  assert.ok([a.status, b.status].every((s) => s === 201), JSON.stringify([a.json, b.json]));
  assert.equal(a.json.data.id, b.json.data.id, 'one job');
  assert.notEqual(a.json.data.id, failed.id, 'a failed job never goes back to processing');
  assert.equal(await creditsUsed(who), 1);
  const done = await finish(who, a.json.data.id);
  assert.equal(done.lifecycle, 'review_ready');
  assert.equal(await creditsUsed(who), 1);
  assert.deepEqual((await ledger(failed.id)).map((r) => r.kind).sort(), ['debit', 'refund']);
  assert.deepEqual((await ledger(done.id)).map((r) => r.kind), ['debit']);
  assert.ok(!(await listJobs(who)).json.data.jobs.some((j: any) => j.id === failed.id), 'replaced by its retry');
  assert.equal((await m.ExtractionJob.findById(failed.id).lean())!.status, 'FAILED');
  assert.equal((await call(who, 'POST', `/${done.id}/retry`)).json.code, 'NOT_RETRYABLE');
});

test('recovery: a restart after the result was read settles one credit and one draft', async () => {
  const who = await company();
  const id = (await upload(who, await textPdf(3))).json.data.id;
  assert.ok(await worker().claim());
  await m.ExtractionJob.updateOne({ _id: id }, { $set: { 'lease.expiresAt': new Date(Date.now() - 1000) } });
  const job = await finish(who, id);
  assert.equal(job.lifecycle, 'review_ready');
  assert.equal(await creditsUsed(who), 1);
  assert.equal((await ledger(id)).length, 1);
  assert.equal(await mongoose.connection.collection('extractiondrafts').countDocuments({ jobId: new Types.ObjectId(id) }), 1);
});

test('concurrency: two workers never process the same job', async () => {
  const who = await company();
  const id = (await upload(who, await textPdf(2))).json.data.id;
  const [a, b] = await Promise.all([worker().claim(), worker().claim()]);
  assert.equal([a, b].filter((j) => j?._id.toString() === id).length, 1);
});

test('delete: not while active or after saving; failed readings remove their file', async () => {
  const who = await company();
  const active = (await upload(who, await textPdf(2))).json.data;
  assert.equal((await app(who, 'DELETE', `/policy-extractions/${active.id}`)).json.code, 'EXTRACTION_ACTIVE');
  await call(who, 'POST', `/${active.id}/cancel`);
  assert.equal((await app(who, 'DELETE', `/policy-extractions/${active.id}`)).status, 200);
  mock.next.push({ kind: 'raw', content: 'bad' }, { kind: 'raw', content: 'bad' });
  const failed = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
  const key = (await m.ExtractionJob.findById(failed.id).lean())!.storage.documentKey!;
  assert.ok(storedFiles().includes(`${key}.pdf`), 'kept for a retry');
  await worker().sweepLocal();
  assert.ok(storedFiles().includes(`${key}.pdf`), 'the cleanup keeps what a retry needs');
  assert.equal((await app(who, 'DELETE', `/policy-extractions/${failed.id}`)).status, 200);
  assert.ok(!storedFiles().includes(`${key}.pdf`));
  const job = await readWith(who, HEALTH);
  const customer = await newCustomer(who);
  await app(who, 'POST', '/policies', policyBody(job, customer._id ?? customer.id));
  assert.equal((await app(who, 'DELETE', `/policy-extractions/${job.id}`)).json.code, 'ALREADY_SAVED');
});

test('isolation: no other company or colleague can list, read, edit, retry, delete or download', async () => {
  const who = await company();
  const job = await readWith(who, HEALTH);
  mock.next.push({ kind: 'raw', content: 'bad' }, { kind: 'raw', content: 'bad' });
  const failed = await finish(who, (await upload(who, await textPdf(2))).json.data.id);
  for (const other of [await company(), await colleague(who)]) {
    assert.equal((await listJobs(other)).json.data.jobs.length, 0);
    assert.equal((await call(other, 'GET', `/${job.id}`)).status, 404);
    assert.equal((await putDraft(other, job.id, { policyNumber: 'HACK' })).status, 404);
    assert.equal((await call(other, 'POST', `/${failed.id}/retry`)).status, 404);
    assert.equal((await app(other, 'DELETE', `/policy-extractions/${job.id}`)).status, 404);
    assert.equal((await app(other, 'GET', `/policy-extractions/${job.id}/document`)).status, 404);
  }
  assert.equal((await call(who, 'GET', `/${job.id}`)).json.data.review.values, null, 'nothing changed');
});

test('lifecycle: only valid moves are allowed', async () => {
  const { canMove } = await import('../../src/modules/platform/extractions/extractionLifecycle.js');
  assert.ok(canMove('queued', 'processing') && canMove('processing', 'review_ready') && canMove('review_ready', 'review_in_progress') && canMove('review_in_progress', 'completed'));
  for (const final of ['completed', 'failed', 'cancelled'] as const) assert.ok(!canMove(final, 'processing') && !canMove(final, 'review_in_progress'));
  assert.ok(!canMove('queued', 'review_ready'));
});

test('cancel during the AI call: the answer is immediate and the AI call stops at once', async () => {
  const who = await company();
  const id = (await upload(who, await textPdf(2))).json.data.id;
  mock.next.push({ kind: 'delay', ms: 1400 });
  const w = worker('node-a', 60_000); // the lease renewal (every 20 s) can't be what stops it
  const tick = w.tick();
  for (let i = 0; i < 200 && (await m.ExtractionJob.findById(id).lean())!.stage !== 'AI_READING'; i++) await new Promise((r) => setTimeout(r, 10));
  const running = (await m.ExtractionJob.findById(id).lean())!.storage;
  const started = Date.now();
  const res = await call(who, 'POST', `/${id}/cancel`);
  assert.equal(res.json.data.status, 'CANCELLED');
  await tick;
  assert.ok(Date.now() - started < 1200, 'the worker stopped before the AI call would have ended');
  const job = (await m.ExtractionJob.findById(id).lean())!;
  assert.equal(job.status, 'CANCELLED', 'a late AI reply cannot bring it back');
  assert.equal(job.storage.limitedKey, null);
  assert.equal(await draftOf(id), null);
  assert.equal(await creditsUsed(who), 0);
  const files = storedFiles();
  for (const key of [running.limitedKey, running.documentKey]) assert.ok(key && !files.includes(`${key}.pdf`), 'this job left no temporary file');
});
