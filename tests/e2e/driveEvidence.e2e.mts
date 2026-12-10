/**
 * Evidence run of the whole agency Google Drive workflow against the MOCK Google (no real Google
 * call is possible: GOOGLE_DRIVE_STORAGE_MODE=mock talks only to a localhost fake, and live mode is
 * refused under APP_ENV=test). Made-up data only.
 *
 * Unlike the integration tests, the backend runs as its OWN process (npx tsx src/server.ts) with its
 * background worker on (RUN_JOBS=true, the Drive copy job every minute), and is stopped and started
 * again in step 10. MongoDB (in memory) and the fake Google live in this process, so they survive the
 * backend restart like a real database and a real Google would.
 *
 * Steps (the brief's numbering):
 *   1 connect the agency's Gmail   2 upload from Customer 360   3 stored in the mock Drive
 *   4 no permanent file left on the server   5 open   6 download   7 storage full, disconnected
 *   8 existing server documents   9 customer-app documents stay on the server   10 restart
 * Every step records the database rows, storage references and files on disk it relied on, and
 * writes them to ../docs/EVIDENCE-GoogleDrive-mock.md (or the path given as the first argument).
 *
 * Run: npm run test:drive-evidence   (about 10 minutes: the worker runs once a minute)
 */
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { PDFDocument } from 'pdf-lib';
import { serveMockGoogleDrive } from '../support/runMockGoogleDrive.js';
import { MOCK_CLIENT_ID } from '../support/mockGoogleDrive.js';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.argv[2] ?? path.resolve(backend, '../docs/EVIDENCE-GoogleDrive-mock.md');
const PORT = 5066;
const base = `http://localhost:${PORT}/api`;

try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it and retry.`);
  process.exit(1);
} catch {
  // nothing listening: good
}

// ------------------------------------------------------------------ evidence log
const md: string[] = [];
let failures = 0;
let passes = 0;
const started = new Date();
const say = (line = '') => {
  md.push(line);
  console.log(line);
};
const section = (title: string) => say(`\n## ${title}\n`);
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passes++;
  else failures++;
  say(`- ${ok ? '**PASS**' : '**FAIL**'} ${name}${detail ? ` (${detail})` : ''}`);
};
const block = (label: string, value: unknown) => {
  say(`\n${label}:\n`);
  say('```json');
  say(JSON.stringify(value, null, 2));
  say('```');
};
const listing = (label: string, lines: string[]) => {
  say(`\n${label}:\n`);
  say('```');
  say(lines.length ? lines.join('\n') : '(empty)');
  say('```');
};

// ------------------------------------------------------------------ environment
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-drive-evidence-'));
const DOCS = path.join(ROOT, 'documents');
const POLICY = path.join(ROOT, 'policy-documents');
const TMP = path.join(ROOT, 'upload-tmp');
for (const d of [DOCS, POLICY, TMP]) fs.mkdirSync(d);

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('insuraa_platform_drive_evidence_test');
const google = await serveMockGoogleDrive(0);
const drive = google.drive;
const env = {
  ...process.env,
  PLATFORM_MONGODB_URI: uri,
  PORT: String(PORT),
  NODE_ENV: 'test',
  APP_ENV: 'test',
  JWT_EXPIRES_IN: '2h',
  RUN_JOBS: 'true', // the background worker, including the Drive copy job
  PROVISIONING_MODE: 'off',
  PINCODE_PROVIDER: 'disabled',
  MALWARE_SCAN_MODE: 'dev_skip',
  AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
  RATE_LIMIT_MAX_REQUESTS: '100000',
  // The same key across restarts, as on a real server: the stored refresh token must still decrypt.
  CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  CUSTOMER_DOCUMENTS_DIR: DOCS,
  POLICY_DOCUMENTS_DIR: POLICY,
  CUSTOMER_UPLOAD_TMP_DIR: TMP,
  CLIENT_URL: 'http://localhost:3000',
  GOOGLE_DRIVE_STORAGE_MODE: 'mock',
  GOOGLE_DRIVE_API_BASE_URL: google.url,
  GOOGLE_OAUTH_CLIENT_ID: MOCK_CLIENT_ID,
  GOOGLE_OAUTH_CLIENT_SECRET: 'local-mock-secret-not-real',
  GOOGLE_DRIVE_OAUTH_REDIRECT_URI: `http://localhost:${PORT}/api/v1/storage/google-drive/callback`,
};

await new Promise<void>((resolve, reject) => {
  const seed = spawn('npx', ['tsx', 'src/scripts/seed.ts'], { cwd: backend, env, shell: true, stdio: ['ignore', 'ignore', 'inherit'] });
  seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited with ${code}`))));
});

let serverNo = 0;
const startServer = async (): Promise<ChildProcess> => {
  serverNo++;
  const log = fs.createWriteStream(path.join(ROOT, `server-${serverNo}.log`));
  const child = spawn('npx', ['tsx', 'src/server.ts'], { cwd: backend, env, shell: true });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return child;
    } catch {
      // starting
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('backend did not start');
};
const stopServer = async (child: ChildProcess) => {
  if (process.platform === 'win32') execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' });
  else child.kill('SIGKILL');
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`${base}/health`);
      await new Promise((r) => setTimeout(r, 500));
    } catch {
      return;
    }
  }
  throw new Error('backend did not stop');
};

const mongo = new MongoClient(uri);
await mongo.connect();
/** The database holding a business collection (the seeded agency may use the shared database). */
const dbOf = async (collection: string): Promise<Db> => {
  const { databases } = await mongo.db().admin().listDatabases();
  for (const d of databases) {
    const db = mongo.db(d.name);
    if ((await db.listCollections({ name: collection }).toArray()).length) return db;
  }
  return mongo.db();
};
const col = async (name: string) => (await dbOf(name)).collection(name);

// ------------------------------------------------------------------ HTTP
type Res = { status: number; json: any; bytes: Buffer; headers: Headers };
const tidOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid as string | undefined;
const call = async (method: string, p: string, o: { token?: string; staff?: boolean; body?: unknown; form?: FormData; cookie?: string } = {}): Promise<Res> => {
  const tid = o.token && o.staff !== false ? tidOf(o.token) : undefined;
  const r = await fetch(base + p, {
    method,
    redirect: 'manual',
    headers: { ...(o.form ? {} : { 'Content-Type': 'application/json' }), ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(tid ? { 'X-Tenant-Id': tid } : {}), ...(o.cookie ? { Cookie: o.cookie } : {}) },
    body: o.form ?? (o.body === undefined ? undefined : JSON.stringify(o.body)),
  });
  const bytes = Buffer.from(await r.arrayBuffer());
  let json: any = {};
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    // binary
  }
  return { status: r.status, json, bytes, headers: r.headers };
};
const pdf = async (label: string) => {
  const d = await PDFDocument.create();
  d.addPage([300, 200]).drawText(`${label} (made-up test document)`, { size: 10, x: 10, y: 100 });
  return Buffer.from(await d.save());
};
const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const md5 = (b: Buffer) => crypto.createHash('md5').update(b).digest('hex');
const form = (fields: Record<string, string>, name: string, bytes: Buffer) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  f.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), name);
  return f;
};
const waitFor = async (what: string, cond: () => Promise<boolean>, timeoutMs = 180_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return (Date.now() - t0) / 1000;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`timed out waiting for: ${what}`);
};

// ------------------------------------------------------------------ evidence helpers
const diskPath = (storageKey: string) => path.join(DOCS, ...storageKey.split('/')) + '.bin';
const filesUnder = (dir: string): string[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)])) : [];
const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/');
const fileRow = async (id: string) => (await col('customerfiles')).findOne({ _id: new ObjectId(id) });
/** A customer file as evidence: the record's storage fields, and whether its server file exists. */
const fileEvidence = async (id: string) => {
  const r = await fileRow(id);
  return r && { _id: r._id, name: r.name, category: r.category, sha256: r.sha256, storageKey: r.storageKey, location: r.location ?? '(absent: on the server)', driveSync: r.driveSync ?? '(absent)', serverFile: fs.existsSync(diskPath(r.storageKey)) ? rel(diskPath(r.storageKey)) : '(none)' };
};
const driveTree = () => {
  const byId = new Map([...drive.files.values()].map((f) => [f.id, f]));
  const pathOf = (id: string): string => {
    const f = byId.get(id);
    if (!f) return '';
    const parent = f.parents[0];
    return parent && byId.has(parent) ? `${pathOf(parent)}/${f.name}` : f.name;
  };
  return [...drive.files.values()].filter((f) => !f.mimeType.endsWith('folder')).map((f) => `${pathOf(f.id)}  [md5 ${crypto.createHash('md5').update(f.bytes).digest('hex')}${f.trashed ? ', in trash' : ''}]`);
};
const tmpEmpty = (when: string) => {
  const left = filesUnder(TMP);
  check(`upload temp folder empty ${when}`, left.length === 0, left.map(rel).join(', '));
};
const redactAccount = (a: any) => a && { _id: a._id, tenantId: a.tenantId, provider: a.provider, email: a.email, googleUserId: a.googleUserId, status: a.status, active: a.active, scopes: a.scopes, quota: a.quota, lastError: a.lastError, connectedAt: a.connectedAt };
const redactCredential = (c: any) =>
  c && Object.fromEntries(Object.entries(c).map(([k, v]) => [k, typeof v === 'string' && v.length > 40 ? `<${v.length} characters, encrypted>` : v instanceof Buffer || (v && typeof v === 'object' && '_bsontype' in (v as object) && (v as any)._bsontype === 'Binary') ? '<binary, encrypted>' : v]));

// ------------------------------------------------------------------ run
let server = await startServer();
const summary: [string, boolean][] = [];
const stepResult = (name: string, fromFailures: number) => summary.push([name, failures === fromFailures]);

say('# Evidence: agency Google Drive workflow against the mock Google');
say('');
say(`Run: ${started.toISOString()}. Generated by \`npm run test:drive-evidence\` (tests/e2e/driveEvidence.e2e.mts).`);
say('');
say('- The backend runs as its own process (`npx tsx src/server.ts`) with the background worker on (`RUN_JOBS=true`); the Drive copy job runs every minute.');
say('- MongoDB (in memory, replica set) and the fake Google live in the test process, so they survive the backend restart in step 10.');
say('- `GOOGLE_DRIVE_STORAGE_MODE=mock`: the backend can reach only the localhost fake Google. No call can reach real Google in mock mode.');
say('- Made-up data only. No token, authorization code or secret is printed: credential fields are replaced by their length.');
say(`- Server folders: documents \`${rel(DOCS)}\`, upload temp \`${rel(TMP)}\` (under a temporary root, removed at the end).`);

const login = await call('POST', '/v1/auth/login', { body: { email: 'owner1@insuraa.com', password: 'password123' } });
const owner = login.json.data.tokens.accessToken as string;
const customerRes = await call('POST', '/v1/app/customers', { token: owner, body: { name: 'Evidence Customer', phone: '9876501234', email: 'evidence.customer@example.com' } });
const customer = customerRes.json.data as { _id: string; code: string; name: string };
const upload = async (name: string, category: string) => {
  const bytes = await pdf(name);
  const r = await call('POST', `/v1/app/customers/${customer._id}/files`, { token: owner, form: form({ name, category }, `${name}.pdf`, bytes) });
  if (r.status !== 201) throw new Error(`upload ${name}: ${r.status} ${JSON.stringify(r.json)}`);
  return { id: r.json.data._id as string, storage: r.json.data.storage as string, bytes, name };
};
const content = (id: string, disposition: 'inline' | 'attachment') => call('GET', `/v1/app/customers/${customer._id}/files/${id}/content?disposition=${disposition}`, { token: owner });
const connect = async () => {
  const start = await call('POST', '/v1/app/storage/google-drive/connect', { token: owner });
  const cookie = (start.headers.get('set-cookie') ?? '').split(';')[0];
  const consent = await fetch(start.json.data.url, { redirect: 'manual' });
  const callback = new URL(consent.headers.get('location')!);
  const r = await call('GET', `${callback.pathname.replace('/api', '')}${callback.search}`, { cookie });
  return { start, cookie, target: new URL(r.headers.get('location')!) };
};
const status = async () => (await call('GET', '/v1/app/storage/google-drive', { token: owner })).json.data;

say(`\nAgency: Client One Insurance (seeded), admin \`owner1@insuraa.com\`. Customer: ${customer.code} - ${customer.name}.`);

// ---- 8 (part 1): a document stored BEFORE Drive is connected
section('Step 8 (before connecting): an existing server document');
let mark = failures;
const existing = await upload('Existing server document', 'KYC');
check('stored on the server (no Drive account yet)', existing.storage === 'server', existing.storage);
const existingBefore = await fileEvidence(existing.id);
block('Record', existingBefore);
check('server file exists', existingBefore!.serverFile !== '(none)');
check('opens before Drive is connected', sha256((await content(existing.id, 'inline')).bytes) === sha256(existing.bytes));
stepResult('8a. Existing server document stored and opens', mark);

// ---- 1
section('Step 1: the agency admin connects its Gmail account');
mark = failures;
const before = await status();
check('settings show Drive available, nothing connected', before.available === true && before.account === null, JSON.stringify({ available: before.available, account: before.account }));
const c1 = await connect();
check('consent URL is the (mock) Google consent page with drive.file scope and PKCE', /\/o\/oauth2\/v2\/auth\?/.test(c1.start.json.data.url) && new URL(c1.start.json.data.url).searchParams.get('scope') === 'openid email https://www.googleapis.com/auth/drive.file' && new URL(c1.start.json.data.url).searchParams.get('code_challenge_method') === 'S256');
check('Google sends the browser back to Settings: connected', c1.target.searchParams.get('drive') === 'connected', c1.target.toString());
const s1 = await status();
check('settings show the Gmail address and Connected', s1.account?.email === 'agency.owner@example.com' && s1.account?.status === 'connected');
const account = await (await col('storageaccounts')).findOne({ active: true });
block('storageaccounts record', redactAccount(account));
const cred = await (await col('credentials')).findOne({ purpose: 'google-drive-refresh-token' });
block('credentials record (refresh token, encrypted)', redactCredential(cred));
check('refresh token stored only encrypted (credentials), bound to <tenantId>:<accountId>', !!cred && cred.ownerId === `${account!.tenantId}:${account!._id}`);
check('no token on the account record', !/1\/\/|ya29\.|refresh_token|access_token/.test(JSON.stringify(account)));
stepResult('1. Admin connects its Gmail account', mark);

// ---- 2
section('Step 2: upload a customer document from Customer 360');
mark = failures;
say('The Customer 360 Documents tab calls `POST /api/v1/app/customers/:id/files` (multipart). Same call here.');
const kyc = await upload('PAN card', 'KYC');
check('API answers 201; document shown as "Copying to Drive"', kyc.storage === 'copying', kyc.storage);
const kycQueued = await fileEvidence(kyc.id);
block('Record right after upload', kycQueued);
check('waiting copy queued (driveSync.state pending)', kycQueued!.driveSync?.state === 'pending');
check('kept on the server until the copy is verified', kycQueued!.serverFile !== '(none)');
check('opens while waiting', sha256((await content(kyc.id, 'inline')).bytes) === sha256(kyc.bytes));
tmpEmpty('after the upload');
stepResult('2. Upload from Customer 360', mark);

// ---- 3
section("Step 3: the document is stored in the agency's Google Drive (mock)");
mark = failures;
const secs3 = await waitFor('the worker copies the PAN card', async () => (await fileRow(kyc.id))?.location?.provider === 'google_drive');
say(`Copied by the background worker after ${secs3.toFixed(0)} s.`);
const kycDone = await fileEvidence(kyc.id);
block('Record after the copy', kycDone);
const kycDrive = drive.files.get((kycDone!.location as any).fileId)!;
check('location.provider = google_drive with the Drive file id, folder id and md5', !!kycDrive && (kycDone!.location as any).md5 === md5(kyc.bytes));
check('driveSync removed (copy finished)', kycDone!.driveSync === '(absent)');
check("Drive copy has the same bytes (md5)", md5(kycDrive.bytes) === md5(kyc.bytes));
check('private markers on the Drive file name the agency and the document', kycDrive.appProperties.insuraaDoc === kyc.id && kycDrive.appProperties.insuraaTenant === String(account!.tenantId));
listing('Files in the mock Google Drive', driveTree());
check(`stored in Insuraa/Customers/${customer.code} - ${customer.name}/KYC & Identity`, driveTree().some((l) => l.startsWith(`Insuraa/Customers/${customer.code} - ${customer.name}/KYC & Identity/PAN card.pdf`)));
check('no sharing / permission call ever sent to Google', !drive.requests.some((q) => /permissions/.test(q.path)));
stepResult("3. Stored in the agency's Drive", mark);

// ---- 4
section('Step 4: no permanent document file remains on the server');
mark = failures;
check('the PAN card file is gone from the server disk', !fs.existsSync(diskPath(kycDone!.storageKey as string)), rel(diskPath(kycDone!.storageKey as string)));
listing('Every file under the server documents folder now', filesUnder(DOCS).map(rel));
tmpEmpty('after the copy');
stepResult('4. No permanent file left on the server', mark);

// ---- 5, 6
section('Step 5: open the document through Insuraa');
mark = failures;
const open = await content(kyc.id, 'inline');
check('200, application/pdf, streamed by Insuraa', open.status === 200 && /application\/pdf/.test(open.headers.get('content-type') ?? ''), `${open.status} ${open.headers.get('content-type')}`);
check('same bytes as uploaded (sha256)', sha256(open.bytes) === sha256(kyc.bytes), sha256(open.bytes));
check('no redirect to Google', !open.headers.get('location'));
stepResult('5. Open through Insuraa', mark);
section('Step 6: download the document through Insuraa');
mark = failures;
const dl = await content(kyc.id, 'attachment');
check('200 with Content-Disposition: attachment', dl.status === 200 && /attachment/.test(dl.headers.get('content-disposition') ?? ''), dl.headers.get('content-disposition') ?? '');
check('same bytes as uploaded (sha256)', sha256(dl.bytes) === sha256(kyc.bytes));
stepResult('6. Download through Insuraa', mark);

// ---- 8 (part 2)
section('Step 8: the existing server document still works, and is moved to Drive in the background');
mark = failures;
const secs8 = await waitFor('the worker moves the existing document', async () => (await fileRow(existing.id))?.location?.provider === 'google_drive');
say(`Moved by the background worker after ${secs8.toFixed(0)} s (queued once nothing else was waiting).`);
const existingAfter = await fileEvidence(existing.id);
block('Record after the move', existingAfter);
check('server file removed after the verified copy (server freed)', existingAfter!.serverFile === '(none)');
check('still opens, same bytes', sha256((await content(existing.id, 'attachment')).bytes) === sha256(existing.bytes));
stepResult('8b. Existing server document works and is moved', mark);

// ---- 7a storage full
section('Step 7a: storage full');
mark = failures;
drive.quota = { limit: '1000000', usage: '1000000', usageInDrive: '900000' };
drive.fail(/^(POST \/upload\/drive\/v3\/files|POST \/drive\/v3\/files)$/, 403, { body: { error: { code: 403, errors: [{ reason: 'storageQuotaExceeded' }] } }, times: 1000 });
say('The mock Google now answers every upload with 403 storageQuotaExceeded (Drive 100 % used).');
const receipt = await upload('Premium receipt', 'Receipt');
await waitFor('the worker meets the full Drive', async () => (await fileRow(receipt.id))?.driveSync?.lastError === 'DRIVE_STORAGE_FULL');
const receiptFull = await fileEvidence(receipt.id);
block('Record while the Drive is full', receiptFull);
const sFull = await status();
block('Settings status (account part)', { email: sFull.account.email, status: sFull.account.status, storageFull: sFull.account.storageFull, lastError: sFull.account.lastError, documents: sFull.documents });
check('Settings show "Storage full"', sFull.account.storageFull === true);
check('document waits on the server and still opens', receiptFull!.serverFile !== '(none)' && sha256((await content(receipt.id, 'inline')).bytes) === sha256(receipt.bytes));
check('still one Google account for the agency (no other account used)', (await (await col('storageaccounts')).countDocuments({ tenantId: account!.tenantId })) === 1);
drive.clearFaults();
drive.quota = { limit: String(15 * 1024 ** 3), usage: String(2 * 1024 ** 3), usageInDrive: String(1024 ** 3) };
say('\nThe agency frees space; the admin clicks "Check storage".');
const refreshed = await call('POST', '/v1/app/storage/google-drive/refresh', { token: owner });
check('"Check storage": warning cleared', refreshed.status === 200 && refreshed.json.data.account.storageFull === false);
const secs7 = await waitFor('the worker copies the waiting receipt', async () => (await fileRow(receipt.id))?.location?.provider === 'google_drive');
say(`Copied ${secs7.toFixed(0)} s later (not an hour later: "Check storage" resumed the waiting copies).`);
block('Record after space returned', await fileEvidence(receipt.id));
check('receipt in Payments & Receipts', driveTree().some((l) => l.includes(`/Payments & Receipts/Premium receipt.pdf`)));
stepResult('7a. Storage full', mark);

// ---- 7b disconnected
section('Step 7b: disconnected account');
mark = failures;
const disc = await call('POST', '/v1/app/storage/google-drive/disconnect', { token: owner });
check('disconnect: 200, nothing connected', disc.status === 200 && disc.json.data.account === null);
check('refresh token deleted', (await (await col('credentials')).countDocuments({ purpose: 'google-drive-refresh-token' })) === 0);
check('access revoked at Google', drive.requests.some((q) => q.path === '/revoke'));
const refused = await content(kyc.id, 'inline');
check('Drive document gives a clear message (409, not connected)', refused.status === 409 && /not connected right now/.test(refused.json.message ?? ''), `${refused.status} ${refused.json.message}`);
const claim = await upload('Claim form', 'Claim');
check('new upload while disconnected: stored on the server (fallback)', claim.storage === 'server', claim.storage);
const claimOnServer = await fileEvidence(claim.id);
block('Record of the upload made while disconnected', claimOnServer);
check('opens from the server', sha256((await content(claim.id, 'inline')).bytes) === sha256(claim.bytes));
const c2 = await connect();
check('reconnect the same Google account', c2.target.searchParams.get('drive') === 'connected');
const accountAgain = await (await col('storageaccounts')).findOne({ active: true });
check('same account record re-used', String(accountAgain!._id) === String(account!._id));
check('Drive documents open again', sha256((await content(kyc.id, 'inline')).bytes) === sha256(kyc.bytes));
await waitFor('the worker moves the upload made while disconnected', async () => (await fileRow(claim.id))?.location?.provider === 'google_drive');
const claimMoved = await fileEvidence(claim.id);
block('That upload after reconnecting', claimMoved);
check('fallback document moved to Drive after reconnecting; server copy removed', claimMoved!.serverFile === '(none)');
stepResult('7b. Disconnected account', mark);

// ---- 9 customer app
section('Step 9: customer mobile-app documents stay on server storage');
mark = failures;
const inv = await call('POST', `/v1/app/customers/${customer._id}/app-invitations`, { token: owner, body: {} });
check('customer invited to the Insuraa Customer app', inv.status === 201, String(inv.status));
const mails = async (template: string) => ((await call('GET', `/dev/outbox?to=${encodeURIComponent('evidence.customer@example.com')}`)).json.data as any[]).find((m) => m.template === template);
const inviteToken = (await mails('customer_invitation')).text.match(/app-invite\/([A-Za-z0-9_-]+)/)[1];
await call('POST', '/v1/customer/auth/invitations/otp', { body: { token: inviteToken } });
const otp = (await mails('customer_otp')).text.match(/\b(\d{6})\b/)[1];
const accepted = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token: inviteToken, otp, password: 'Secure#2026', name: 'Evidence Customer' } });
const customerToken = accepted.json.data.tokens.accessToken as string;
const vaultBytes = await pdf('Customer own Aadhaar copy');
const vaultUp = await call('POST', '/v1/customer/documents', { token: customerToken, staff: false, form: form({ category: 'identity', name: 'My ID card' }, 'my-id.pdf', vaultBytes) });
check('customer uploads in the app (201)', vaultUp.status === 201, `${vaultUp.status} ${JSON.stringify(vaultUp.json).slice(0, 120)}`);
const vaultId = (vaultUp.json.data?.id ?? vaultUp.json.data?._id) as string;
const vaultCol = await col('vaultdocuments');
say('\nWaiting 75 s so the worker runs at least once with this document present.');
await new Promise((r) => setTimeout(r, 75_000));
const vaultDoc = await vaultCol.findOne({ _id: new ObjectId(vaultId) });
const vaultKey = vaultDoc?.storageKey ?? vaultDoc?.versions?.[0]?.storageKey;
block('Customer vault record (vaultdocuments)', vaultDoc && { _id: vaultDoc._id, ownerCustomerId: vaultDoc.ownerCustomerId, category: vaultDoc.category, name: vaultDoc.name, storageKey: vaultKey, location: vaultDoc.location ?? '(absent: server)', driveSync: vaultDoc.driveSync ?? '(absent)', serverFile: vaultKey && fs.existsSync(diskPath(vaultKey)) ? rel(diskPath(vaultKey)) : '(none)' });
check('vault document has no Drive location and is never queued', !!vaultDoc && !vaultDoc.location && !vaultDoc.driveSync);
check('its file is on the server disk', !!vaultKey && fs.existsSync(diskPath(vaultKey)));
check('nothing of it in the mock Drive (no upload of its bytes or name)', ![...drive.files.values()].some((f) => f.name.includes('My ID card') || md5(f.bytes) === md5(vaultBytes)));
const vaultOpen = await call('GET', `/v1/customer/documents/${vaultId}/content?disposition=attachment`, { token: customerToken, staff: false });
check('customer opens it (same bytes)', vaultOpen.status === 200 && sha256(vaultOpen.bytes) === sha256(vaultBytes));
stepResult('9. Customer-app documents stay on the server', mark);

// ---- 10 restart
section('Step 10: restart the backend and worker');
mark = failures;
const policyPdf = await upload('Policy schedule', 'Policy Schedule');
const snapshot = await (await col('customerfiles')).find({}, { projection: { name: 1, location: 1, driveSync: 1 } }).toArray();
await stopServer(server);
say('Backend process (API + worker) killed right after an upload, before the worker could copy it.');
const pendingAtStop = await fileEvidence(policyPdf.id);
block('Record while the backend is down', pendingAtStop);
check('upload status persisted while down: pending, kept on the server', pendingAtStop!.driveSync?.state === 'pending' && pendingAtStop!.serverFile !== '(none)');
const tokensBefore = drive.requests.filter((q) => q.path === '/token').length;
server = await startServer();
say('Backend started again (same database, same encryption key).');
const after = await (await col('customerfiles')).find({}, { projection: { name: 1, location: 1, driveSync: 1 } }).toArray();
const same = snapshot.every((s) => JSON.stringify(after.find((a) => String(a._id) === String(s._id))?.location ?? null) === JSON.stringify(s.location ?? null));
check('every document reference (location: provider, Drive file id, folder, md5) unchanged after restart', same);
const s10 = await status();
check('Settings after restart: still connected, same address', s10.account?.status === 'connected' && s10.account?.email === 'agency.owner@example.com');
check('Drive document opens after restart (new access token from the stored, encrypted refresh token)', sha256((await content(kyc.id, 'inline')).bytes) === sha256(kyc.bytes) && drive.requests.filter((q) => q.path === '/token').length > tokensBefore);
const secs10 = await waitFor('the restarted worker copies the pending upload', async () => (await fileRow(policyPdf.id))?.location?.provider === 'google_drive');
say(`The restarted worker copied it after ${secs10.toFixed(0)} s.`);
const policyDone = await fileEvidence(policyPdf.id);
block('Record after the restart', policyDone);
check('copied once (exactly one Drive file with this name)', [...drive.files.values()].filter((f) => f.name === 'Policy schedule.pdf').length === 1);
check('server copy removed after the verified copy', policyDone!.serverFile === '(none)');
stepResult('10. Restart backend and worker', mark);

// ---- final state
section('Final state');
const all = await (await col('customerfiles')).find({}).toArray();
block(
  'All agency documents (customerfiles)',
  all.map((r) => ({ name: r.name, location: r.location ? `${r.location.provider} file ${r.location.fileId}` : 'server', driveSync: r.driveSync?.state ?? null, serverFile: fs.existsSync(diskPath(r.storageKey)) }))
);
check('every agency document is in Drive', all.every((r) => r.location?.provider === 'google_drive'));
const remaining = filesUnder(DOCS).map(rel);
listing('Files left on the server documents folder', remaining);
check('only the customer-app (vault) file is left on the server', remaining.length === 1 && !!vaultKey && remaining[0] === rel(diskPath(vaultKey)));
tmpEmpty('at the end');
listing('Mock Google Drive', driveTree());
const audits = await (await col('auditlogs')).aggregate([{ $match: { action: /^(storage|document)\./ } }, { $group: { _id: '$action', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
block('Audit log (Drive events, counts)', Object.fromEntries(audits.map((a) => [a._id, a.n])));
check('audit log holds no token or authorization code', !/1\/\/|ya29\.|4\/mock-|refresh_token|access_token/.test(JSON.stringify(await (await col('auditlogs')).find({ action: /^(storage|document)\./ }).toArray())));
const serverLogs = fs.readdirSync(ROOT).filter((f) => f.startsWith('server-')).map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
check('server logs hold no token or authorization code', !/1\/\/test-refresh|ya29\.|4\/mock-|local-mock-secret/.test(serverLogs));

// ---- cleanup
section('Cleanup of temporary files');
await stopServer(server);
await mongo.close();
await google.close();
await rs.stop({ doCleanup: true, force: true });
fs.rmSync(ROOT, { recursive: true, force: true });
check('test server stopped, in-memory database removed, temporary root deleted', !fs.existsSync(ROOT), rel(ROOT));

section('Summary');
say('| Step | Result |');
say('|---|---|');
for (const [name, ok] of summary) say(`| ${name} | ${ok ? 'PASS' : 'FAIL'} |`);
say('');
say(`**${passes} checks passed, ${failures} failed.** Finished ${new Date().toISOString()} (${((Date.now() - started.getTime()) / 60000).toFixed(1)} min).`);
fs.writeFileSync(OUT, md.join('\n') + '\n');
console.log(`\nEvidence written to ${OUT}`);
process.exit(failures ? 1 : 0);
