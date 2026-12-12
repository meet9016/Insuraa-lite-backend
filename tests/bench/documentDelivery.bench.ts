/**
 * Document delivery benchmark: opens documents through Insuraa's real HTTP API (in-memory MongoDB)
 * with Google Drive played by the localhost fake (tests/support/mockGoogleDrive.ts). Made-up data only;
 * GOOGLE_DRIVE_STORAGE_MODE=mock, so nothing can reach the real Google.
 *
 * The fake answers in microseconds, so every call to "Google" goes through a wrapper that adds a
 * round trip (BENCH_GOOGLE_RTT_MS, default 120 ms, roughly India to Google's API front ends plus
 * Drive's own processing) and a download speed (BENCH_GOOGLE_MBPS, default 40 Mbit/s).
 * These are assumptions, not measurements of Google: the numbers compare code paths, not networks.
 *
 *   npx tsx tests/bench/documentDelivery.bench.ts            (prints a table and a JSON line)
 *
 * Uses only the HTTP API, so the same file measures the code before and after a change.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { PDFDocument } from 'pdf-lib';
import { MOCK_CLIENT_ID } from '../support/mockGoogleDrive.js';
import { serveMockGoogleDrive } from '../support/runMockGoogleDrive.js';

const RTT = Number(process.env.BENCH_GOOGLE_RTT_MS ?? 120);
const MBPS = Number(process.env.BENCH_GOOGLE_MBPS ?? 40);
const REPEAT = Number(process.env.BENCH_REPEAT ?? 15);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Google calls made through the wrapper, by kind. */
const googleCalls = { token: 0, metadata: 0, media: 0, other: 0 };
const resetCalls = () => Object.keys(googleCalls).forEach((k) => (googleCalls[k as keyof typeof googleCalls] = 0));

/** fetch with a simulated round trip and download speed (body throttled chunk by chunk). */
const slowFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.pathname === '/token') googleCalls.token++;
  else if (url.searchParams.get('alt') === 'media') googleCalls.media++;
  else if (/^\/drive\/v3\/files\/[A-Za-z0-9_-]+$/.test(url.pathname) && (init?.method ?? 'GET') === 'GET') googleCalls.metadata++;
  else googleCalls.other++;
  await sleep(RTT);
  const res = await fetch(input, init);
  if (!res.body || url.searchParams.get('alt') !== 'media') return res;
  const bytesPerMs = (MBPS * 1_000_000) / 8 / 1000;
  const reader = res.body.getReader();
  const throttled = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) return controller.close();
      for (let i = 0; i < value.length; i += 64 * 1024) {
        const part = value.subarray(i, i + 64 * 1024);
        await sleep(part.length / bytesPerMs);
        controller.enqueue(part);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(throttled, { status: res.status, headers: res.headers });
};

/** A valid PDF of about `mb` megabytes (one page showing an incompressible PNG). */
const pdfOf = async (label: string, mb: number) => {
  const d = await PDFDocument.create();
  const page = d.addPage([400, 400]);
  page.drawText(label, { x: 20, y: 380, size: 10 });
  if (mb > 0) {
    const side = Math.ceil(Math.sqrt((mb * 1024 * 1024) / 3));
    const raw = Buffer.alloc((side * 3 + 1) * side);
    for (let y = 0; y < side; y++) crypto.randomFillSync(raw, y * (side * 3 + 1) + 1, side * 3);
    // No '/' bytes: the upload check refuses PDFs whose bytes contain names like /JS or /AA.
    for (let i = 0; i < raw.length; i++) if (raw[i] === 0x2f) raw[i] = 0x30;
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(zlib.crc32(td) >>> 0);
      return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(side, 0);
    ihdr.writeUInt32BE(side, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
    const img = await d.embedPng(png);
    page.drawImage(img, { x: 20, y: 20, width: 360, height: 340 });
  }
  return Buffer.from(await d.save());
};

let base = '';
type Timed = { status: number; ttfbMs: number; totalMs: number; bytes: number; headers: Headers };
const timed = async (p: string, token: string, headers: Record<string, string> = {}): Promise<Timed> => {
  const tid = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid;
  const t0 = performance.now();
  const r = await fetch(base + p, { headers: { Authorization: `Bearer ${token}`, 'X-Tenant-Id': tid, ...headers } });
  const ttfbMs = performance.now() - t0;
  const bytes = (await r.arrayBuffer()).byteLength;
  return { status: r.status, ttfbMs, totalMs: performance.now() - t0, bytes, headers: r.headers };
};
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)];
const fmt = (n: number) => `${n.toFixed(1)}`;

const rows: Record<string, unknown>[] = [];
const record = (scenario: string, samples: Timed[], extra: Record<string, unknown> = {}) => {
  const row = {
    scenario,
    n: samples.length,
    status: [...new Set(samples.map((s) => s.status))].join('/'),
    ttfbMedianMs: +fmt(median(samples.map((s) => s.ttfbMs))),
    totalMedianMs: +fmt(median(samples.map((s) => s.totalMs))),
    totalP95Ms: +fmt(p95(samples.map((s) => s.totalMs))),
    bytes: samples[0]?.bytes ?? 0,
    google: { ...googleCalls },
    ...extra,
  };
  rows.push(row);
  console.log(`${scenario.padEnd(48)} ${row.status.padEnd(7)} ttfb ${String(row.ttfbMedianMs).padStart(8)} ms  total ${String(row.totalMedianMs).padStart(8)} ms  p95 ${String(row.totalP95Ms).padStart(8)} ms  ${String(row.bytes).padStart(9)} B  google ${JSON.stringify(row.google)}`);
};

const main = async () => {
  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-bench-docs-'));
  const policyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-bench-policy-'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-bench-tmp-'));
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const served = await serveMockGoogleDrive();
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_bench_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '100000',
    RATE_LIMIT_MAX_REQUESTS: '100000',
    RUN_JOBS: 'false',
    CUSTOMER_DOCUMENTS_DIR: docsDir,
    CUSTOMER_UPLOAD_TMP_DIR: tmpDir,
    POLICY_DOCUMENTS_DIR: policyDir,
    CUSTOMER_UPLOAD_MAX_MB: '30',
    GOOGLE_DRIVE_STORAGE_MODE: 'mock',
    GOOGLE_DRIVE_API_BASE_URL: served.url,
    GOOGLE_OAUTH_CLIENT_ID: MOCK_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: 'local-mock-secret-not-real',
    CLIENT_URL: 'http://localhost:3000',
    GOOGLE_DRIVE_MOVE_EXISTING: 'false',
  });
  const TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  const ctx = await import('../../src/core/context/requestContext.js');
  const { legacyModels } = await import('../../src/core/db/tenantModels.js');
  const { Tenant } = await import('../../src/modules/platform/tenants/tenant.model.js');
  const runtime = await import('../../src/modules/platform/storage/driveRuntime.js');
  const sync = await import('../../src/jobs/driveSync.job.js');
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  const { createApp } = await import('../../src/app.js');
  const server: Server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}/api`;
  runtime.setDriveTestHooks({ fetchImpl: slowFetch, oauth: { clientId: MOCK_CLIENT_ID, clientSecret: 'local-mock-secret-not-real', redirectUri: `http://127.0.0.1:${port}/api/v1/storage/google-drive/callback` } });

  const api = async (method: string, p: string, token?: string, body?: unknown, extra: Record<string, string> = {}) => {
    const tid = token ? JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid : undefined;
    const r = await fetch(base + p, { method, redirect: 'manual', headers: { ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}`, 'X-Tenant-Id': tid } : {}), ...extra }, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json: any = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* binary */
    }
    return { status: r.status, json, text, headers: r.headers };
  };

  const { tenant } = await ctx.runAsPlatform(() => TenantService.createTenantWithOwner({ tenantName: 'Bench Agency', owner: { name: 'Bench Owner', email: 'owner@bench.test', password: 'password123' }, enforceSingleTrial: false }));
  const login = await api('POST', '/v1/auth/login', undefined, { email: 'owner@bench.test', password: 'password123' });
  const token: string = login.json.data.tokens.accessToken;
  const ownerId = new Types.ObjectId(login.json.data.user._id as string);
  let customerId!: Types.ObjectId;
  await ctx.runWithContext({ tenantId: tenant._id, models: legacyModels(), permissions: [] }, async () => {
    customerId = (await legacyModels().Customer.create({ name: 'Bench Customer', phone: '9876543210', createdBy: ownerId }))._id;
  });
  const upload = async (bytes: Buffer, name: string) => {
    const f = new FormData();
    f.append('name', name);
    f.append('category', 'KYC');
    f.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), `${name}.pdf`);
    const r = await api('POST', `/v1/app/customers/${customerId}/files`, token, f);
    if (r.status !== 201) throw new Error(`upload failed: ${r.status} ${r.text}`);
    return r.json.data._id as string;
  };

  // A document kept on the server (uploaded before Drive is connected).
  const localId = await upload(await pdfOf('server copy', 0.2), 'Local small');

  // Connect the fake Google account (consent answers at once).
  const start = await api('POST', '/v1/app/storage/google-drive/connect', token);
  const cookie = (start.headers.get('set-cookie') ?? '').split(';')[0];
  const consent = await fetch(start.json.data.url, { redirect: 'manual' });
  const cb = new URL(consent.headers.get('location')!);
  const fin = await api('GET', `${cb.pathname.replace('/api', '')}${cb.search}`, undefined, undefined, { Cookie: cookie });
  if (!/drive=connected/.test(fin.headers.get('location') ?? '')) throw new Error(`connect failed: ${fin.headers.get('location')}`);

  const smallBytes = await pdfOf('small drive doc', 0.2);
  const largeBytes = await pdfOf('large drive doc', 12);
  const smallId = await upload(smallBytes, 'Drive small');
  const largeId = await upload(largeBytes, 'Drive large');
  const extraIds = [];
  for (let i = 0; i < 5; i++) extraIds.push(await upload(await pdfOf(`extra ${i}`, 0.2), `Extra ${i}`));
  const t = (await Tenant.findById(tenant._id).lean()) as any;
  for (let i = 0; i < 5; i++) await sync.syncTenantDocuments(t);
  const list = await api('GET', `/v1/app/customers/${customerId}/files`, token);
  const inDrive = (list.json.data as { _id: string; storage: string }[]).filter((f) => f.storage === 'drive').length;
  if (inDrive < 7) throw new Error(`only ${inDrive} documents reached the fake Drive`);
  const url = (id: string) => `/v1/app/customers/${customerId}/files/${id}/content`;
  console.log(`\nGoogle RTT ${RTT} ms, ${MBPS} Mbit/s; small ${smallBytes.length} B, large ${largeBytes.length} B; ${REPEAT} repeats\n`);

  // Token refreshes are not part of a view: warm the access token first.
  await timed(url(extraIds[4]), token);

  // 1. Small Drive PDF: first view, then repeated views.
  resetCalls();
  record('drive small: first view', [await timed(url(smallId), token)]);
  resetCalls();
  const smallRepeat: Timed[] = [];
  for (let i = 0; i < REPEAT; i++) smallRepeat.push(await timed(url(smallId), token));
  record('drive small: repeated views', smallRepeat);
  const etag = smallRepeat[0].headers.get('etag');
  resetCalls();
  const reval: Timed[] = [];
  for (let i = 0; i < REPEAT; i++) reval.push(await timed(url(smallId), token, etag ? { 'If-None-Match': etag } : {}));
  record('drive small: browser revalidation (If-None-Match)', reval, { etag: etag ?? null });

  // 2. Large Drive PDF.
  resetCalls();
  record('drive large: first view', [await timed(url(largeId), token)]);
  resetCalls();
  const largeRepeat: Timed[] = [];
  for (let i = 0; i < 5; i++) largeRepeat.push(await timed(url(largeId), token));
  record('drive large: repeated views', largeRepeat);
  resetCalls();
  const ranged: Timed[] = [];
  for (let i = 0; i < 5; i++) ranged.push(await timed(url(largeId), token, { Range: 'bytes=0-65535' }));
  record('drive large: first 64 KB (Range)', ranged, { contentRange: ranged[0].headers.get('content-range') });

  // 3. Ten people open the same uncached document at once.
  resetCalls();
  const t0 = performance.now();
  const burst = await Promise.all(Array.from({ length: 10 }, () => timed(url(extraIds[0]), token)));
  record('drive small: 10 concurrent first views', burst, { wallMs: +fmt(performance.now() - t0) });

  // 4. A list of documents opened one after another (each opened once).
  resetCalls();
  const each: Timed[] = [];
  for (const id of extraIds.slice(1, 4)) each.push(await timed(url(id), token));
  record('drive small: 3 different documents, once each', each);

  // 5. Server copy, for comparison.
  resetCalls();
  const local: Timed[] = [];
  for (let i = 0; i < REPEAT; i++) local.push(await timed(url(localId), token));
  record('server disk small: repeated views', local);
  const localEtag = local[0].headers.get('etag');
  const localReval: Timed[] = [];
  for (let i = 0; i < REPEAT; i++) localReval.push(await timed(url(localId), token, localEtag ? { 'If-None-Match': localEtag } : {}));
  record('server disk small: revalidation', localReval);

  // 6. The document list (metadata only, from MongoDB; Drive is never called).
  resetCalls();
  const lists: Timed[] = [];
  for (let i = 0; i < REPEAT; i++) lists.push(await timed(`/v1/app/customers/${customerId}/files`, token));
  record('document list (9 files)', lists);

  console.log(`\nBENCH_JSON ${JSON.stringify({ rttMs: RTT, mbps: MBPS, rows })}`);
  runtime.setDriveTestHooks({});
  await new Promise((r) => server.close(r));
  await served.close();
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
  for (const d of [docsDir, policyDir, tmpDir]) fs.rmSync(d, { recursive: true, force: true });
};

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
