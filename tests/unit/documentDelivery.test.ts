/**
 * Fast document delivery: the in-memory caches (documentCache.ts), HTTP validators and ranges
 * (documentDelivery.ts), one token refresh for many requests (driveOAuth.ts), and the cached,
 * parallel, ranged Drive read (driveProvider.ts openContent) against the in-process fake Google.
 * Made-up data only; nothing reaches the real Google.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import mongoose from 'mongoose';
import { MOCK_BASE, MOCK_CLIENT_ID, MockGoogleDrive } from '../support/mockGoogleDrive.js';
import { DriveGate } from '../../src/modules/platform/storage/googleDrive/driveGate.js';
import { DriveError } from '../../src/modules/platform/storage/googleDrive/driveErrors.js';
import { RefreshingTokenSource } from '../../src/modules/platform/storage/googleDrive/driveOAuth.js';
import { DriveClient } from '../../src/modules/platform/storage/googleDrive/driveClient.js';
import { DriveAccountRef, GoogleDriveProvider, MemoryFolderStore } from '../../src/modules/platform/storage/googleDrive/driveProvider.js';
import { ByteCache, createDriveCaches, driveCacheKey, forgetAccount, forgetFile, SingleFlight, TtlSet } from '../../src/modules/platform/storage/documentCache.js';
import { documentEtag, matchesEtag, parseRange } from '../../src/modules/platform/storage/documentDelivery.js';

const oid = () => new mongoose.Types.ObjectId().toString();
const CLIENT = { clientId: MOCK_CLIENT_ID, clientSecret: 'test-client-secret-value', redirectUri: 'https://api.example.test/api/v1/storage/google/callback' };
const fakePdf = (size = 2048) => Buffer.concat([Buffer.from('%PDF-1.4\n% test document, no real data\n'), crypto.randomBytes(size)]);
const read = async (s: Readable) => {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
};

// ---------------------------------------------------------------- caches

test('ByteCache: least recently used goes first within the byte budget; per-file limit; time to live', () => {
  let now = 0;
  const c = new ByteCache({ maxBytes: 100, maxItemBytes: 60, ttlMs: 1000, now: () => now });
  c.set('a', Buffer.alloc(40));
  c.set('b', Buffer.alloc(40));
  assert.ok(c.get('a'), 'a used: b is now the oldest');
  c.set('c', Buffer.alloc(40));
  assert.equal(c.get('b'), null, 'b evicted');
  assert.ok(c.get('a') && c.get('c'));
  assert.equal(c.stats().bytes, 80);
  c.set('big', Buffer.alloc(61));
  assert.equal(c.get('big'), null, 'larger than one file may be: never kept');
  assert.equal(c.accepts(61), false);
  now = 1000;
  assert.equal(c.get('a'), null, 'expired');
  assert.equal(c.stats().bytes, 40);
  c.deleteWhere((k) => k === 'c');
  assert.equal(c.stats().bytes, 0);
  assert.equal(new ByteCache({ maxBytes: 0, maxItemBytes: 10, ttlMs: 10 }).enabled, false, '0 MB turns it off');
});

test('TtlSet and SingleFlight: answers expire; simultaneous callers share one run (and its error)', async () => {
  let now = 0;
  const s = new TtlSet({ ttlMs: 10, now: () => now });
  s.add('x');
  assert.equal(s.has('x'), true);
  now = 10;
  assert.equal(s.has('x'), false);
  const off = new TtlSet({ ttlMs: 0 });
  off.add('x');
  assert.equal(off.has('x'), false, 'ttl 0: never trusted');

  const f = new SingleFlight<number>();
  let runs = 0;
  const slow = () => new Promise<number>((r) => setTimeout(() => r(++runs), 5));
  assert.deepEqual(await Promise.all([f.run('k', slow), f.run('k', slow), f.run('k', slow)]), [1, 1, 1]);
  assert.equal(await f.run('k', slow), 2, 'a later call runs again');
  const boom = () => Promise.reject(new Error('boom'));
  const both = await Promise.allSettled([f.run('e', boom), f.run('e', boom)]);
  assert.ok(both.every((r) => r.status === 'rejected'));
  assert.equal(f.size, 0);
});

test('cache keys: agency, account, file, checksum and document; forgetting one account or file', () => {
  const c = createDriveCaches({ maxBytes: 1000, maxItemBytes: 1000, ttlMs: 1000, verifyTtlMs: 1000 });
  const a = { tenantId: oid(), accountId: oid(), fileId: 'drvfile000001', md5: 'a'.repeat(32), documentId: oid() };
  const b = { ...a, tenantId: oid(), accountId: oid() };
  const kA = driveCacheKey(a);
  const kB = driveCacheKey(b);
  assert.notEqual(kA, kB, 'same Drive file id in two agencies: two entries');
  assert.notEqual(kA, driveCacheKey({ ...a, md5: 'b'.repeat(32) }), 'another checksum: another entry');
  c.content.set(kA, Buffer.from('A'));
  c.content.set(kB, Buffer.from('B'));
  c.verified.add(kA);
  forgetAccount(c, a.tenantId, a.accountId);
  assert.equal(c.content.get(kA), null);
  assert.equal(c.verified.has(kA), false);
  assert.ok(c.content.get(kB), 'another agency untouched');
  forgetFile(c, b.tenantId, b.accountId, b.fileId);
  assert.equal(c.content.get(kB), null);
});

// ---------------------------------------------------------------- HTTP validators and ranges

test('parseRange: one range of bytes; suffix and open ranges; out of bounds is unsatisfiable; the rest is ignored', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=900-', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseRange('bytes=990-5000', 1000), { start: 990, end: 999 }, 'end clamped');
  assert.equal(parseRange('bytes=1000-', 1000), 'unsatisfiable');
  assert.equal(parseRange('bytes=-0', 1000), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-1,5-9', 1000), null, 'several ranges: whole document');
  assert.equal(parseRange('bytes=9-1', 1000), null, 'reversed: ignored');
  assert.equal(parseRange('items=0-1', 1000), null);
  assert.equal(parseRange('bytes=-', 1000), null);
  assert.equal(parseRange(undefined, 1000), null);
  assert.equal(parseRange('bytes=0-99999999999999999', 1000), null, 'absurd numbers: ignored');
});

test('ETags: strong, stable for the same stored bytes, different otherwise; If-None-Match lists and *', () => {
  const t = documentEtag('file', 'abc', 'f'.repeat(64), 10);
  assert.match(t, /^"[A-Za-z0-9_-]{32}"$/);
  assert.equal(t, documentEtag('file', 'abc', 'f'.repeat(64), 10));
  assert.notEqual(t, documentEtag('file', 'abd', 'f'.repeat(64), 10));
  assert.notEqual(t, documentEtag('file', 'abc', 'f'.repeat(64), 11));
  assert.equal(matchesEtag(t, t), true);
  assert.equal(matchesEtag(`"x", ${t}`, t), true);
  assert.equal(matchesEtag(`W/${t}`, t), true);
  assert.equal(matchesEtag('*', t), true);
  assert.equal(matchesEtag('"other"', t), false);
  assert.equal(matchesEtag(undefined, t), false);
});

// ---------------------------------------------------------------- access tokens

test('tokens: many requests at once while the token is refreshed make one call to Google', async () => {
  const google = new MockGoogleDrive();
  const refresh = google.issueRefreshToken();
  let loads = 0;
  const gate = new DriveGate({ mode: 'mock', complianceApproved: false, mockBaseUrl: MOCK_BASE });
  const tokens = new RefreshingTokenSource({ gate, client: CLIENT, fetchImpl: google.fetch, loadRefreshToken: async () => (loads++, refresh) });
  const got = await Promise.all(Array.from({ length: 10 }, () => tokens.get()));
  assert.equal(new Set(got).size, 1);
  assert.equal(google.requests.filter((r) => r.path === '/token').length, 1);
  assert.equal(loads, 1, 'the stored refresh token is decrypted once');
  // A forced refresh (after a 401) also shares: two at once, one call.
  await Promise.all([tokens.get(true), tokens.get(true)]);
  assert.equal(google.requests.filter((r) => r.path === '/token').length, 2);
  // A failed refresh is not remembered: the next call tries again.
  google.revokeAll();
  await assert.rejects(tokens.get(true));
  await assert.rejects(tokens.get(true));
  assert.equal(google.requests.filter((r) => r.path === '/token').length, 4);
});

// ---------------------------------------------------------------- the cached Drive read

const setup = (cache: { maxBytes?: number; maxItemBytes?: number; ttlMs?: number; verifyTtlMs?: number } = {}) => {
  const google = new MockGoogleDrive();
  const refresh = google.issueRefreshToken();
  const gate = new DriveGate({ mode: 'mock', complianceApproved: false, mockBaseUrl: MOCK_BASE });
  const tokens = new RefreshingTokenSource({ gate, client: CLIENT, fetchImpl: google.fetch, loadRefreshToken: async () => refresh });
  const client = new DriveClient({ gate, tokens, fetchImpl: google.fetch, retryBaseMs: 1, sleep: async () => undefined, maxRetries: 1 });
  let now = 1_000_000;
  const caches = createDriveCaches({ maxBytes: cache.maxBytes ?? 1024 * 1024, maxItemBytes: cache.maxItemBytes ?? 512 * 1024, ttlMs: cache.ttlMs ?? 60_000, verifyTtlMs: cache.verifyTtlMs ?? 10_000, now: () => now });
  const account: DriveAccountRef = { _id: oid(), tenantId: oid(), status: 'connected', rootFolderId: null };
  const p = new GoogleDriveProvider({ client: () => client, folders: new MemoryFolderStore(), currentTenantId: () => account.tenantId, caches });
  const media = () => google.requests.filter((r) => r.query.alt === 'media').length;
  const metadata = () => google.requests.filter((r) => /^\/drive\/v3\/files\/[^/]+$/.test(r.path) && r.method === 'GET' && r.query.alt !== 'media').length;
  const put = async (bytes = fakePdf()) => {
    const documentId = oid();
    const loc = await p.put({ account, kind: 'agency_customer_file', documentId, customer: { id: oid(), code: 'CUS-1', name: 'Test Customer' }, category: 'KYC', fileName: 'kyc.pdf', mimeType: 'application/pdf', bytes });
    google.requests.length = 0;
    return { documentId, loc, bytes };
  };
  return { google, p, caches, account, media, metadata, put, tick: (ms: number) => (now += ms) };
};

test('provider cache: a document opened again comes from memory with no Google call; re-checked after the trust time', async () => {
  const s = setup();
  const d = await s.put();
  const first = await s.p.openContent(s.account, d.loc, d.documentId);
  assert.equal(first.source, 'drive');
  assert.deepEqual(await read(first.stream), d.bytes);
  assert.equal(s.metadata(), 1);
  assert.equal(s.media(), 1);
  const metaQuery = s.google.requests.find((r) => r.query.fields)!.query.fields;
  assert.equal(metaQuery, 'id,md5Checksum,trashed,appProperties', 'only the fields the check needs');

  const again = await s.p.openContent(s.account, d.loc, d.documentId);
  assert.equal(again.source, 'cache');
  assert.deepEqual(await read(again.stream), d.bytes);
  assert.equal(s.metadata() + s.media(), 2, 'no Google call');

  s.tick(10_000);
  const later = await s.p.openContent(s.account, d.loc, d.documentId);
  assert.equal(later.source, 'cache');
  await read(later.stream);
  assert.equal(s.metadata(), 2, 'one metadata call after the trust time');
  assert.equal(s.media(), 1, 'the bytes are not downloaded again');
});

test('provider cache: a file trashed in Drive is refused at the next check and forgotten', async () => {
  const s = setup();
  const d = await s.put();
  await read((await s.p.openContent(s.account, d.loc, d.documentId)).stream);
  s.google.trashExternally(d.loc.fileId);
  s.tick(10_000);
  await assert.rejects(s.p.openContent(s.account, d.loc, d.documentId), (e: unknown) => e instanceof DriveError && e.code === 'DRIVE_FILE_MISSING');
  assert.equal(s.caches.content.stats().entries, 0, 'kept copy dropped');
  s.google.untrashExternally(d.loc.fileId);
  const back = await s.p.openContent(s.account, d.loc, d.documentId);
  assert.equal(back.source, 'drive', 'read from Google again');
  assert.deepEqual(await read(back.stream), d.bytes);
});

test('provider cache: when the check fails, the download started alongside is cancelled and nothing is passed on', async () => {
  const s = setup();
  const d = await s.put();
  s.google.files.get(d.loc.fileId)!.appProperties.insuraaDoc = oid(); // another document's file
  await assert.rejects(s.p.openContent(s.account, d.loc, d.documentId), (e: unknown) => e instanceof DriveError && e.code === 'DRIVE_TENANT_MISMATCH');
  assert.equal(s.caches.content.stats().entries, 0);
  assert.equal(s.caches.loading.size, 0, 'no download left waiting');
  // Changed content (MD5 differs from the stored one) is refused too.
  const e = await s.put();
  s.google.changeContentExternally(e.loc.fileId, fakePdf());
  await assert.rejects(s.p.openContent(s.account, e.loc, e.documentId), (err: unknown) => err instanceof DriveError && err.code === 'DRIVE_CHECKSUM_MISMATCH');
});

test('provider cache: ten people opening the same document at once make one check and one download', async () => {
  const s = setup();
  const d = await s.put();
  const all = await Promise.all(Array.from({ length: 10 }, () => s.p.openContent(s.account, d.loc, d.documentId)));
  for (const o of all) assert.deepEqual(await read(o.stream), d.bytes);
  assert.equal(s.metadata(), 1);
  assert.equal(s.media(), 1);
  assert.equal(all.filter((o) => o.source === 'drive').length, 1);
});

test('provider cache: byte ranges from memory, or asked from Google as a range; large files are never kept', async () => {
  const s = setup({ maxItemBytes: 100 * 1024 });
  const d = await s.put(fakePdf(50 * 1024));
  const part = await s.p.openContent(s.account, d.loc, d.documentId, { start: 10, end: 19 });
  assert.equal(part.status, 206);
  assert.equal(part.source, 'drive');
  assert.deepEqual(await read(part.stream), d.bytes.subarray(10, 20));
  assert.equal(s.google.requests.filter((r) => r.query.alt === 'media').length, 1);
  assert.equal(s.caches.content.stats().entries, 0, 'a range is not kept');
  await read((await s.p.openContent(s.account, d.loc, d.documentId)).stream);
  const cached = await s.p.openContent(s.account, d.loc, d.documentId, { start: 100, end: 199 });
  assert.equal(cached.source, 'cache');
  assert.equal(cached.status, 206);
  assert.deepEqual(await read(cached.stream), d.bytes.subarray(100, 200));

  const big = await s.put(fakePdf(150 * 1024));
  await read((await s.p.openContent(s.account, big.loc, big.documentId)).stream);
  const again = await s.p.openContent(s.account, big.loc, big.documentId);
  assert.equal(again.source, 'drive', 'over the per-file limit: streamed again');
  assert.deepEqual(await read(again.stream), big.bytes);
});

test('provider cache: a download cut off by the reader is not kept; another agency can never use the cache', async () => {
  const s = setup();
  const d = await s.put(fakePdf(200 * 1024));
  const o = await s.p.openContent(s.account, d.loc, d.documentId);
  o.stream.destroy();
  await new Promise((r) => setImmediate(r));
  assert.equal(s.caches.content.stats().entries, 0);
  assert.equal(s.caches.loading.size, 0);
  await read((await s.p.openContent(s.account, d.loc, d.documentId)).stream);
  assert.equal(s.caches.content.stats().entries, 1);

  // Agency B, with a provider in B's context, using A's account or location: refused before the cache.
  const asB = new GoogleDriveProvider({ client: () => { throw new Error('no client for B'); }, folders: new MemoryFolderStore(), currentTenantId: () => oid(), caches: s.caches });
  await assert.rejects(asB.openContent(s.account, d.loc, d.documentId), (e: unknown) => e instanceof DriveError && e.code === 'DRIVE_TENANT_MISMATCH');
  // A's account object with another document id (a record pointing at someone else's file): its own key, checked with Google.
  await assert.rejects(s.p.openContent(s.account, d.loc, oid()), (e: unknown) => e instanceof DriveError && e.code === 'DRIVE_TENANT_MISMATCH');
});

test('provider: removing a document forgets its cached copy', async () => {
  const s = setup();
  const d = await s.put();
  await read((await s.p.openContent(s.account, d.loc, d.documentId)).stream);
  assert.equal(s.caches.content.stats().entries, 1);
  await s.p.remove(s.account, d.loc);
  assert.equal(s.caches.content.stats().entries, 0);
  assert.equal(s.google.files.get(d.loc.fileId)!.trashed, true);
});

test('client: change feed (drive.file: Insuraa’s files only) is read page by page from a stored position', async () => {
  const s = setup();
  const client = (s.p as unknown as { deps: { client: () => DriveClient } }).deps.client();
  const start = await client.changesStartToken();
  const d = await s.put();
  const e = await s.put();
  s.google.trashExternally(d.loc.fileId);
  s.google.changesPageSize = 2;
  const all = [];
  let page: string | null = start;
  let pages = 0;
  for (;;) {
    const r = await client.changes(page!);
    pages++;
    assert.ok(r.changes.length <= 2);
    all.push(...r.changes);
    if (r.next) {
      assert.equal(r.newStart, null, 'a middle page has no new start');
      page = r.next;
      continue;
    }
    assert.ok(r.newStart, 'the last page says where the next read starts');
    break;
  }
  assert.ok(pages > 1);
  assert.ok(all.some((c) => c.fileId === d.loc.fileId && c.file?.trashed === true));
  assert.ok(all.some((c) => c.fileId === e.loc.fileId && c.file?.md5Checksum === e.loc.md5));
  await assert.rejects(client.changes('not a token!'), (err: unknown) => err instanceof DriveError && err.code === 'DRIVE_BAD_REQUEST');
  assert.ok(!s.google.requests.some((r) => /permissions/.test(r.path) || /webViewLink|webContentLink|permissions/.test(r.query.fields ?? '')), 'never a sharing call');
});
