/**
 * Complete workflow test over HTTP (npm run test:workflow), with MOCK Atlas infrastructure:
 * a local mock Atlas API whose "M0 clusters" are real auth-enabled mongods. Never calls real Atlas.
 *
 *  A. Super Admin creates ABC and XYZ -> each gets its own project, M0 cluster, database, user
 *     and credential, provisioned automatically to READY; duplicates create nothing extra.
 *  B. Rahul: one global account, Admin in ABC and Staff in XYZ via invitations; one login,
 *     picker, switching without logging in again; permissions enforced per organization.
 *  C. Customers, policies and claims stored in each tenant database; cross-tenant reads,
 *     writes and references refused, including under parallel requests.
 *  D. Security: forged/missing tab header, suspended org, inactive membership, expired and
 *     revoked sessions, refresh-token reuse, invitation token reuse/tampering/expiry/races,
 *     mustChangePassword, cross-tab conflict, wrong _system.meta tenant and environment,
 *     tenant DB failure (no fallback), unauthorized permissions, no secrets in logs/responses.
 *  E. Legacy tenants (seeded with provisioning off) keep working, a pre-registry tenant is
 *     backfilled, then provisioned and migrated (dry run, verify, switch, no duplicate run;
 *     source data kept).
 *  F. Capacity and failures: no capacity -> WAITING_CAPACITY (no paid tier) -> retry; Atlas
 *     429, timeout, 5xx on cluster/user creation recovered; non-retryable -> review, cleanup, retry.
 *     Public signup (mock mode on) creates a shared-database workspace and no Atlas resources.
 *  G. Self-service lifecycle: registration with email + SMS verification -> the same 10-step
 *     provisioning -> 7-day trial with 50 policies / 50 AI credits (quota enforced) -> trial end
 *     blocks EVERY company user (old tokens, refresh, login) -> lifecycle job: TRIAL_EXPIRED with
 *     14-day retention, then CLEANUP_ELIGIBLE (never deleted automatically) -> Super Admin typed-name
 *     deletion -> DELETED, only that client's resources removed; one trial per email ever.
 *     Cleanup runs in the background: the test waits for job.cleanup to reach COMPLETED (the
 *     earlier synchronous cleanup returned when done; it now returns at once and the worker
 *     finishes it, waiting for Atlas's asynchronous cluster deletion).
 * Prints PASS/FAIL per check and exits non-zero on any failure.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import { spawn, execSync, ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAtlas } from '../support/mockAtlasServer.js';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5066;
const base = `http://localhost:${PORT}/api`;
const ORG = '1a'.repeat(12);
const CLIENT_ID = 'mdb_sa_id_workflowtest';
const ATLAS_SECRET = `wf-${crypto.randomBytes(12).toString('hex')}`;
const ENC_KEY = crypto.randomBytes(32).toString('base64');
const JWT_SECRET = crypto.randomBytes(32).toString('hex');
const JWT_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
const PW = { owner: 'Owner-pass-123', rahul: 'Rahul-pass-123', changed: 'Changed-pass-456' };

let failures = 0;
let passes = 0;
const check = (name: string, cond: unknown, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra.slice(0, 400)}`);
  if (cond) passes++;
  else failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const responses: string[] = [];
const sensitiveSeen: string[] = [];

type Res = { status: number; json: any; cookie: string };
const tidOf = (token?: string) => {
  try {
    return token ? JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid : undefined;
  } catch {
    return undefined;
  }
};
const call = async (method: string, p: string, o: { token?: string; body?: unknown; cookie?: string; tenantHeader?: string | null; scanSkip?: boolean } = {}): Promise<Res> => {
  const header = o.tenantHeader === null ? undefined : (o.tenantHeader ?? tidOf(o.token));
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      ...(header ? { 'X-Tenant-Id': header } : {}),
      ...(o.cookie ? { Cookie: o.cookie, 'X-CSRF-Protection': '1' } : {}),
    },
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  const text = await res.text();
  if (!o.scanSkip) responses.push(text);
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, json, cookie: (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ') };
};
const waitFor = async <T>(fn: () => Promise<T | false | null | undefined>, timeoutMs = 90_000, everyMs = 300): Promise<T | null> => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(everyMs);
  }
  return null;
};
const outboxToken = async (to: string, template = 'invitation') => {
  const r = await call('GET', `/dev/outbox?to=${encodeURIComponent(to)}`, { scanSkip: true });
  const msg = (r.json.data ?? []).find((m: any) => m.template === template || (template === 'invitation' && m.template === 'invitation_reminder'));
  const token = decodeURIComponent(msg?.text.match(/(?:invite|reset-password)\?token=([^\s]+)/)?.[1] ?? '');
  if (token) sensitiveSeen.push(token);
  return token;
};

// ---------------- environment ----------------
const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const platformUri = rs.getUri('insuraa_platform_workflow_test');
const mock = new MockAtlas({ clientId: CLIENT_ID, clientSecret: ATLAS_SECRET, orgIds: [ORG], clusterReadyAfterPolls: 2 });
mock.byNameUnknownAs401 = true; // as observed on real Atlas (401 NOT_IN_GROUP for unknown names)
const atlasUrl = await mock.start();

const baseEnv: NodeJS.ProcessEnv = {
  PINCODE_PROVIDER: 'disabled', // never call the internet from tests
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  NODE_ENV: 'test',
  APP_ENV: 'test',
  PLATFORM_MONGODB_URI: platformUri,
  JWT_SECRET,
  JWT_REFRESH_SECRET,
  JWT_EXPIRES_IN: '15m',
  CREDENTIAL_ENCRYPTION_KEY: ENC_KEY,
  RATE_LIMIT_MAX_REQUESTS: '100000',
  AUTH_RATE_LIMIT_MAX_REQUESTS: '100000',
};
const serverEnv: NodeJS.ProcessEnv = {
  ...baseEnv,
  PORT: String(PORT),
  RUN_JOBS: 'true',
  PROVISIONING_MODE: 'mock',
  ATLAS_API_BASE_URL: atlasUrl,
  ATLAS_ORG_ID: ORG,
  ATLAS_SERVICE_ACCOUNT_CLIENT_ID: CLIENT_ID,
  ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: ATLAS_SECRET,
  ATLAS_TENANT_ACCESS_CIDRS: '127.0.0.1/32',
  PROVISIONING_WORKER_INTERVAL_MS: '250',
  PROVISIONING_RETRY_BASE_MS: '100',
  PROVISIONING_CAPACITY_RETRY_MS: '600000',
  ATLAS_HTTP_TIMEOUT_MS: '1500',
  LIFECYCLE_JOB_INTERVAL_MS: '1000', // Scenario G: the lifecycle job runs every second
  SESSION_ROTATION_GRACE_MS: '800',
};

const runScript = (script: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn('npx', ['tsx', script, ...args], { cwd: backend, env, shell: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => resolve({ code, out }));
  });

// Legacy data: seeded with provisioning OFF (LEGACY_SHARED tenants, shared customers).
const seed = await runScript('src/scripts/seed.ts', [], { ...baseEnv, PROVISIONING_MODE: 'off' });
if (seed.code !== 0) {
  console.error(seed.out);
  process.exit(1);
}
const db = await MongoClient.connect(platformUri);
const pdb = db.db();
// Simulate a tenant written before the registry existed (no `infra` at all).
await pdb.collection('tenants').updateOne({ name: /^Client Two/ }, { $unset: { infra: '' } });

let serverLog = '';
const server: ChildProcess = spawn('npx', ['tsx', 'src/server.ts'], { cwd: backend, env: serverEnv, shell: true });
server.stdout!.on('data', (d) => (serverLog += d));
server.stderr!.on('data', (d) => (serverLog += d));
await waitFor(async () => (await fetch(`${base}/health`).then((r) => r.ok).catch(() => false)) || null, 60_000, 500);

const tenantDb = async (tenantId: string) => {
  const project = await pdb.collection('atlasprojects').findOne({ tenantId: new ObjectId(tenantId) });
  const client = await MongoClient.connect(mock.rootUri(project!.atlasProjectId, 'insuraa-tenant'));
  return { client, db: client.db(`insuraa_${tenantId}`) };
};

try {
  // ======================= Scenario A: two clients =======================
  const saLogin = await call('POST', '/v1/platform/auth/login', { body: { email: 'superadmin@insuraa.com', password: 'password123' } });
  const sa = saLogin.json.data.tokens.accessToken as string;
  check('A: super admin login (refresh token only in cookie)', saLogin.status === 200 && !saLogin.json.data.tokens.refreshToken && saLogin.cookie.includes('insuraa_sa_rt='));

  const createClient = async (name: string, ownerEmail: string) => {
    const r = await call('POST', '/v1/platform/tenants', { token: sa, body: { companyName: name, owner: { email: ownerEmail } } });
    return r;
  };
  const waitReady = async (tenantId: string, timeout = 90_000) =>
    waitFor(async () => {
      const r = await call('GET', `/v1/platform/tenants/${tenantId}/infrastructure`, { token: sa });
      return r.json.data?.workspaceStatus === 'READY' ? r.json.data : null;
    }, timeout);

  const abcRes = await createClient('ABC Insurance', 'owner@abc.test');
  check('A: create ABC returns provisioning state, no password', abcRes.status === 201 && abcRes.json.data.provisioning?.jobId && !JSON.stringify(abcRes.json).includes('temporaryPassword'), JSON.stringify(abcRes.json));
  const abcId = abcRes.json.data.tenant.id as string;
  const dupA = await call('POST', `/v1/platform/tenants/${abcId}/provision`, { token: sa });
  check('A: duplicate provisioning request reuses the same job', dupA.status === 200 && dupA.json.data.jobId === abcRes.json.data.provisioning.jobId, JSON.stringify(dupA.json));
  const abcInfra = await waitReady(abcId);
  check('A: ABC becomes READY', !!abcInfra, 'timeout');
  check('A: ABC has its own project, M0 cluster, database and credential', abcInfra?.project?.atlasProjectId && abcInfra.cluster?.tier === 'M0' && abcInfra.databaseName === `insuraa_${abcId}` && abcInfra.hasDatabaseCredential, JSON.stringify(abcInfra));
  check('A: one job, completed', abcInfra?.jobs?.length === 1 && abcInfra.jobs[0].status === 'COMPLETED');

  const xyzRes = await createClient('XYZ Insurance', 'owner@xyz.test');
  const xyzId = xyzRes.json.data.tenant.id as string;
  const xyzInfra = await waitReady(xyzId);
  check('A: XYZ becomes READY independently', !!xyzInfra);
  check('A: separate projects, clusters and databases', xyzInfra && abcInfra && xyzInfra.project.atlasProjectId !== abcInfra.project.atlasProjectId && xyzInfra.cluster.id !== abcInfra.cluster.id && xyzInfra.databaseName !== abcInfra.databaseName);
  const creds = await pdb.collection('credentials').find({ purpose: 'tenant-db-password', ownerId: { $in: [abcId, xyzId] } }).toArray();
  check('A: separate encrypted credentials (no plaintext stored)', creds.length === 2 && creds[0].ciphertext !== creds[1].ciphertext && !('password' in creds[0]));
  check('A: network access list is the backend /32 only', JSON.stringify(mock.accessLists.get(abcInfra?.project.atlasProjectId)) === JSON.stringify([{ cidrBlock: '127.0.0.1/32', comment: 'insuraa-backend-test' }]));
  check('A: Atlas saw one project per client (no duplicates)', [...mock.projects.values()].filter((p) => p.name.endsWith(abcId)).length === 1);
  check('A: infrastructure view has no connection strings or secrets', !JSON.stringify(abcInfra).match(/mongodb:\/\/|password|secret|ciphertext/i));

  // Owners accept their invitations and set their own passwords.
  const acceptNew = async (email: string, name: string, password: string) =>
    call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await outboxToken(email), name, password } });
  const abcOwner = await acceptNew('owner@abc.test', 'Asha ABC', PW.owner);
  check('A: ABC owner accepts and lands in READY workspace', abcOwner.status === 200 && abcOwner.json.data.role === 'owner' && abcOwner.json.data.tenant.workspaceStatus === 'READY', JSON.stringify(abcOwner.json));
  const xyzOwner = await acceptNew('owner@xyz.test', 'Xavier XYZ', PW.owner);
  let abcOwnerTok = abcOwner.json.data.tokens.accessToken as string;
  let xyzOwnerTok = xyzOwner.json.data.tokens.accessToken as string;
  const trialStarted = (await call('GET', '/v1/auth/me', { token: abcOwnerTok })).json.data?.tenant;
  check('A: trial started when the workspace became READY', trialStarted?.trialDaysLeft === 7, JSON.stringify(trialStarted));

  // ======================= Scenario B: shared identity =======================
  const inviteRahulAbc = await call('POST', '/v1/app/team/invitations', { token: abcOwnerTok, body: { email: 'rahul@shared.test', role: 'admin' } });
  check('B: ABC invites Rahul as admin (no account details revealed)', inviteRahulAbc.status === 201 && !('user' in inviteRahulAbc.json.data), JSON.stringify(inviteRahulAbc.json));
  const rahulJoinAbc = await acceptNew('rahul@shared.test', 'Rahul Patel', PW.rahul);
  check('B: Rahul accepts (new account, own password)', rahulJoinAbc.status === 200);
  const inviteRahulXyz = await call('POST', '/v1/app/team/invitations', { token: xyzOwnerTok, body: { email: 'rahul@shared.test', role: 'staff' } });
  const inviteUnknown = await call('POST', '/v1/app/team/invitations', { token: xyzOwnerTok, body: { email: 'nobody@nowhere.test', role: 'staff' } });
  check('B: invitation response identical for existing and unknown emails', inviteRahulXyz.status === 201 && inviteUnknown.status === 201 && JSON.stringify(Object.keys(inviteRahulXyz.json.data).sort()) === JSON.stringify(Object.keys(inviteUnknown.json.data).sort()) && inviteRahulXyz.json.message === inviteUnknown.json.message);
  const rahulMembershipsBefore = await pdb.collection('memberships').countDocuments({ tenantId: new ObjectId(xyzId) });
  const preview = await call('POST', '/v1/auth/invitations/preview', { body: { token: await outboxToken('rahul@shared.test') } });
  check('B: no membership exists before acceptance', rahulMembershipsBefore === 1 && preview.json.data?.next === 'sign_in', JSON.stringify(preview.json));
  const rahulJoinXyz = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'existing', token: await outboxToken('rahul@shared.test'), email: 'rahul@shared.test', password: PW.rahul } });
  check('B: Rahul accepts XYZ with his existing login', rahulJoinXyz.status === 200 && rahulJoinXyz.json.data.role === 'staff', JSON.stringify(rahulJoinXyz.json));
  const rahulUser = await pdb.collection('users').find({ email: 'rahul@shared.test' }).toArray();
  const rahulMemberships = await pdb.collection('memberships').find({ userId: rahulUser[0]?._id }).toArray();
  check('B: one global user, two memberships', rahulUser.length === 1 && rahulMemberships.length === 2);

  const rahulLogin = await call('POST', '/v1/auth/login', { body: { email: 'rahul@shared.test', password: PW.rahul } });
  check('B: one login shows the picker with ABC and XYZ', rahulLogin.json.data?.next === 'select_tenant' && rahulLogin.json.data.workspaces.map((w: any) => w.name).sort().join() === 'ABC Insurance,XYZ Insurance', JSON.stringify(rahulLogin.json));
  const rahulCookie = rahulLogin.cookie;
  const rAbc = await call('POST', '/v1/auth/select-tenant', { body: { selectionToken: rahulLogin.json.data.selectionToken, tenantId: abcId } });
  const rahulAbcTok = rAbc.json.data.tokens.accessToken as string;
  check('B: in ABC Rahul has admin permissions', rAbc.json.data.role === 'admin' && rAbc.json.data.permissions.includes('team.invite'));
  const adminAction = await call('POST', '/v1/app/team/invitations', { token: rahulAbcTok, body: { email: 'helper@abc.test', role: 'staff' } });
  check('B: admin-only action works in ABC', adminAction.status === 201, JSON.stringify(adminAction.json));
  const rXyz = await call('POST', '/v1/auth/switch-tenant', { token: rahulAbcTok, body: { tenantId: xyzId } });
  const rahulXyzTok = rXyz.json.data.tokens.accessToken as string;
  check('B: switches to XYZ without logging in again (staff permissions)', rXyz.status === 200 && rXyz.json.data.role === 'staff' && !rXyz.json.data.permissions.includes('team.invite'));
  const adminInXyz = await call('POST', '/v1/app/team/invitations', { token: rahulXyzTok, body: { email: 'helper@xyz.test', role: 'staff' } });
  check('B: the same admin action fails in XYZ', adminInXyz.status === 403 && adminInXyz.json.code === 'PERMISSION_REQUIRED', JSON.stringify(adminInXyz.json));

  // ======================= Scenario C: data isolation =======================
  const cA = await call('POST', '/v1/app/customers', { token: rahulAbcTok, body: { name: 'Anita ABC', email: 'anita@cust.test', phone: '9000000001' } });
  const cX = await call('POST', '/v1/app/customers', { token: xyzOwnerTok, body: { name: 'Xena XYZ', email: 'xena@cust.test', phone: '9000000002' } });
  check('C: customers created in both organizations', cA.status === 201 && cX.status === 201);
  const aCustId = cA.json.data._id;
  const xCustId = cX.json.data._id;
  check('C: XYZ cannot read ABC customer', (await call('GET', `/v1/app/customers/${aCustId}`, { token: xyzOwnerTok })).status === 404);
  check('C: ABC cannot read XYZ customer', (await call('GET', `/v1/app/customers/${xCustId}`, { token: abcOwnerTok })).status === 404);
  const policy = (token: string, customerId: string, n: string) =>
    call('POST', '/v1/app/policies', { token, body: { policyNumber: n, customerId, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 50000000, premiumPaise: 1200000, startDate: '2026-01-01', endDate: '2027-12-31', activate: true } });
  const pA = await policy(abcOwnerTok, aCustId, 'ABC/POL/1');
  const pX = await policy(xyzOwnerTok, xCustId, 'XYZ/POL/1');
  check('C: policies created and Active (server-validated)', pA.status === 201 && pA.json.data.effectiveStatus === 'Active' && pX.status === 201, JSON.stringify(pA.json));
  check('C: cross-tenant policy read refused', (await call('GET', `/v1/app/policies/${pX.json.data._id}`, { token: abcOwnerTok })).status === 404);
  const crossPolicy = await policy(abcOwnerTok, xCustId, 'ABC/POL/2');
  check('C: a policy cannot reference another tenant\'s customer', crossPolicy.status === 400 && crossPolicy.json.code === 'CUSTOMER_NOT_FOUND', JSON.stringify(crossPolicy.json));
  const claim = (token: string, policyId: string) => call('POST', '/v1/app/claims', { token, body: { policyId, incidentDate: '2026-06-01', description: 'Hospitalisation claim', claimedAmountPaise: 2500000 } });
  const clA = await claim(abcOwnerTok, pA.json.data._id);
  const clX = await claim(xyzOwnerTok, pX.json.data._id);
  check('C: claims created with server claim numbers', clA.status === 201 && /^CLM-\d{8}-[0-9A-F]{6}$/.test(clA.json.data.claimNumber) && clX.status === 201, JSON.stringify(clA.json));
  check('C: cross-tenant claim read refused', (await call('GET', `/v1/app/claims/${clX.json.data._id}`, { token: abcOwnerTok })).status === 404);
  const crossClaim = await claim(abcOwnerTok, pX.json.data._id);
  check('C: a claim cannot reference another tenant\'s policy', crossClaim.status === 400 && crossClaim.json.code === 'POLICY_NOT_FOUND');
  const staffDecide = await call('POST', `/v1/app/claims/${clX.json.data._id}/status`, { token: rahulXyzTok, body: { status: 'UnderReview' } });
  const staffApprove = await call('POST', `/v1/app/claims/${clX.json.data._id}/status`, { token: rahulXyzTok, body: { status: 'Approved' } });
  check('C: staff can review but not decide a claim (claims.decide)', staffDecide.status === 200 && staffApprove.status === 403, `${staffDecide.status} ${staffApprove.status}`);
  const ownerApprove = await call('POST', `/v1/app/claims/${clX.json.data._id}/status`, { token: xyzOwnerTok, body: { status: 'Approved', approvedAmountPaise: 2000000 } });
  check('C: owner approves within the claimed amount', ownerApprove.status === 200 && ownerApprove.json.data.approvedAmountPaise === 2000000);
  const staffProfile = await call('PUT', `/v1/app/staff/${rahulUser[0]._id}/profile`, { token: abcOwnerTok, body: { designation: 'Branch Admin', employeeCode: 'ABC-001', branch: 'Pune' } });
  const xyzStaffView = await call('GET', `/v1/app/staff/${rahulUser[0]._id}`, { token: xyzOwnerTok });
  check('C: staff profiles are per organization', staffProfile.status === 200 && staffProfile.json.data.profile.designation === 'Branch Admin' && xyzStaffView.status === 200 && xyzStaffView.json.data.profile === null, JSON.stringify(xyzStaffView.json));
  // Added with the controller/service refactor: claim edits (PATCH) were not exercised.
  const clAEdit = await call('PATCH', `/v1/app/claims/${clA.json.data._id}`, { token: abcOwnerTok, body: { description: 'Hospitalisation claim, bills attached', claimedAmountPaise: 2400000 } });
  check('C: an open claim can be edited and the edit is in its history', clAEdit.status === 200 && clAEdit.json.data.claimedAmountPaise === 2400000 && clAEdit.json.data.history.at(-1)?.action === 'updated', JSON.stringify(clAEdit.json).slice(0, 300));
  const clATooMuch = await call('PATCH', `/v1/app/claims/${clA.json.data._id}`, { token: abcOwnerTok, body: { claimedAmountPaise: 999999999999 } });
  check('C: a claim edit above the sum insured is refused', clATooMuch.status === 400 && clATooMuch.json.code === 'AMOUNT_EXCEEDS_COVER', JSON.stringify(clATooMuch.json));
  const crossEdit = await call('PATCH', `/v1/app/claims/${clX.json.data._id}`, { token: abcOwnerTok, body: { description: 'Edited by another organization' } });
  check('C: cross-tenant claim edit refused', crossEdit.status === 404, String(crossEdit.status));
  // Added with the controller/service refactor: policy delete (DELETE) was not exercised.
  const draftA = await call('POST', '/v1/app/policies', { token: abcOwnerTok, body: { policyNumber: 'ABC/DRAFT/1', customerId: aCustId, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 50000000, premiumPaise: 1200000, startDate: '2026-01-01', endDate: '2027-12-31' } });
  const crossDelete = await call('DELETE', `/v1/app/policies/${draftA.json.data?._id}`, { token: xyzOwnerTok });
  const draftDeleted = await call('DELETE', `/v1/app/policies/${draftA.json.data?._id}`, { token: abcOwnerTok });
  const draftGone = await call('GET', `/v1/app/policies/${draftA.json.data?._id}`, { token: abcOwnerTok });
  check('C: a draft policy can be deleted by its own organization only', draftA.status === 201 && draftA.json.data.status === 'Draft' && crossDelete.status === 404 && draftDeleted.status === 200 && draftGone.status === 404, `${draftA.status} ${crossDelete.status} ${draftDeleted.status} ${draftGone.status}`);
  const activeDelete = await call('DELETE', `/v1/app/policies/${pA.json.data._id}`, { token: abcOwnerTok });
  check('C: an active policy cannot be deleted (POLICY_NOT_DRAFT)', activeDelete.status === 400 && activeDelete.json.code === 'POLICY_NOT_DRAFT', JSON.stringify(activeDelete.json));

  const abcDb = await tenantDb(abcId);
  const xyzDb = await tenantDb(xyzId);
  check('C: ABC data is in ABC\'s own database', (await abcDb.db.collection('customers').countDocuments()) === 1 && (await abcDb.db.collection('policies').countDocuments()) === 1 && (await abcDb.db.collection('claims').countDocuments()) === 1);
  check('C: nothing of ABC/XYZ in the shared platform collections', (await pdb.collection('customers').countDocuments({ tenantId: { $in: [new ObjectId(abcId), new ObjectId(xyzId)] } })) === 0);
  check('C: identity marker present', ((await abcDb.db.collection('_system.meta').findOne({}))?.tenantId === abcId));
  const parallel = await Promise.all(Array.from({ length: 30 }, (_, i) => call('GET', '/v1/app/customers', { token: i % 2 ? abcOwnerTok : xyzOwnerTok })));
  check('C: 30 parallel requests each see only their own tenant', parallel.every((r, i) => r.status === 200 && r.json.data.length === 1 && r.json.data[0].name === (i % 2 ? 'Anita ABC' : 'Xena XYZ')));

  // ======================= Scenario D: security =======================
  check('D: invalid tenant id on switch refused', (await call('POST', '/v1/auth/switch-tenant', { token: rahulAbcTok, body: { tenantId: 'not-an-id' } })).status === 400);
  const forged = await call('GET', '/v1/app/customers', { token: rahulAbcTok, tenantHeader: xyzId });
  check('D: forged X-Tenant-Id -> 409 TENANT_MISMATCH', forged.status === 409 && forged.json.code === 'TENANT_MISMATCH');
  const missing = await call('GET', '/v1/app/customers', { token: rahulAbcTok, tenantHeader: null });
  check('D: missing X-Tenant-Id -> 428 (require mode)', missing.status === 428 && missing.json.code === 'TENANT_HEADER_REQUIRED');
  // Cross-tab: a tab still showing ABC holds the XYZ token after a switch elsewhere.
  const before = (await call('GET', '/v1/app/customers', { token: abcOwnerTok })).json.data.length;
  const tabWrite = await call('POST', '/v1/app/customers', { token: rahulXyzTok, tenantHeader: abcId, body: { name: 'Wrong Tab', email: 'wrongtab@cust.test', phone: '9000000003' } });
  check('D: cross-tab write refused, nothing saved', tabWrite.status === 409 && (await xyzDb.db.collection('customers').countDocuments({ email: 'wrongtab@cust.test' })) === 0 && before === 1);

  // Test change (lifecycle phase): suspending a company now also ends the sessions of its users who
  // have no other usable company, so the old token is a revoked session (401); a new login gets
  // 403 ACCOUNT_SUSPENDED (code renamed from TENANT_SUSPENDED). Rahul (also in ABC) keeps his session.
  await call('PATCH', `/v1/platform/tenants/${xyzId}/status`, { token: sa, body: { status: 'suspended', reason: 'test' } });
  const susp = await call('GET', '/v1/app/customers', { token: xyzOwnerTok });
  const suspLogin = await call('POST', '/v1/auth/login', { body: { email: 'owner@xyz.test', password: PW.owner } });
  check('D: suspended organization -> old token ended, login 403 ACCOUNT_SUSPENDED', susp.status === 401 && susp.json.code === 'SESSION_REVOKED' && suspLogin.status === 403 && suspLogin.json.code === 'ACCOUNT_SUSPENDED');
  const suspendedInvite = await call('POST', '/v1/app/team/invitations', { token: rahulXyzTok, body: { email: 'late@xyz.test', role: 'staff' } });
  check('D: suspended organization cannot invite (member of another company: 403)', suspendedInvite.status === 403 && suspendedInvite.json.code === 'ACCOUNT_SUSPENDED');
  await call('PATCH', `/v1/platform/tenants/${xyzId}/status`, { token: sa, body: { status: 'active' } });
  xyzOwnerTok = (await call('POST', '/v1/auth/login', { body: { email: 'owner@xyz.test', password: PW.owner } })).json.data?.tokens?.accessToken;
  check('D: reactivated organization works again', (await call('GET', '/v1/app/customers', { token: xyzOwnerTok })).status === 200);

  // Sessions: per-device revoke, expiry, refresh rotation and reuse.
  const devA = await call('POST', '/v1/auth/login', { body: { email: 'owner@abc.test', password: PW.owner } });
  const devB = await call('POST', '/v1/auth/login', { body: { email: 'owner@abc.test', password: PW.owner } });
  const devATok = devA.json.data.tokens.accessToken;
  const devBTok = devB.json.data.tokens.accessToken;
  const sessions = await call('GET', '/v1/auth/sessions', { token: devATok });
  const other = sessions.json.data.find((s: any) => !s.current);
  await call('DELETE', `/v1/auth/sessions/${other?.id}`, { token: devATok });
  const devBAfter = await call('GET', '/v1/app/customers', { token: devBTok });
  check('D: one device revoked, the other keeps working', devBAfter.status === 401 && devBAfter.json.code === 'SESSION_REVOKED' && (await call('GET', '/v1/app/customers', { token: devATok })).status === 200);
  const r1 = await call('POST', '/v1/auth/refresh', { cookie: devA.cookie, body: { tenantId: abcId } });
  check('D: refresh rotates the cookie and returns only an access token', r1.status === 200 && r1.cookie.includes('insuraa_rt=') && r1.cookie !== devA.cookie && !r1.json.data.tokens.refreshToken);
  const graceReuse = await call('POST', '/v1/auth/refresh', { cookie: devA.cookie, body: { tenantId: abcId } });
  check('D: the previous cookie still works inside the grace window (parallel tabs)', graceReuse.status === 200);
  await sleep(1000);
  const reuse = await call('POST', '/v1/auth/refresh', { cookie: devA.cookie, body: { tenantId: abcId } });
  check('D: reused old refresh token -> 401 REFRESH_REUSED', reuse.status === 401 && reuse.json.code === 'REFRESH_REUSED', JSON.stringify(reuse.json));
  const afterReuse = await call('POST', '/v1/auth/refresh', { cookie: r1.cookie, body: { tenantId: abcId } });
  check('D: reuse revoked the whole session (new cookie dead too)', afterReuse.status === 401 && (await call('GET', '/v1/app/customers', { token: devATok })).status === 401);
  const noCsrf = await fetch(`${base}/v1/auth/refresh`, { method: 'POST', headers: { Cookie: rahulCookie, 'Content-Type': 'application/json' }, body: '{}' });
  check('D: refresh without the CSRF header refused', noCsrf.status === 403);
  const devC = await call('POST', '/v1/auth/login', { body: { email: 'owner@abc.test', password: PW.owner } });
  await pdb.collection('sessions').updateOne({ _id: new ObjectId(devC.cookie.split('=')[1].split('.')[0]) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  check('D: expired session -> 401', (await call('GET', '/v1/app/customers', { token: devC.json.data.tokens.accessToken })).status === 401);

  // Invitations: reuse, tampering, expiry and races.
  const used = await outboxToken('rahul@shared.test');
  check('D: used invitation token refused', (await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'existing', token: used, email: 'rahul@shared.test', password: PW.rahul } })).status === 400);
  await call('POST', '/v1/app/team/invitations', { token: abcOwnerTok, body: { email: 'race@abc.test', role: 'staff' } });
  const raceToken = await outboxToken('race@abc.test');
  const tampered = raceToken.slice(0, -2) + (raceToken.endsWith('AA') ? 'BB' : 'AA');
  check('D: tampered invitation token refused', (await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: tampered, name: 'Racer', password: 'Race-pass-123' } })).status === 400);
  const races = await Promise.all([1, 2, 3].map((i) => call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: raceToken, name: `Racer ${i}`, password: 'Race-pass-123' } })));
  check('D: concurrent acceptance succeeds exactly once', races.filter((r) => r.status === 200).length === 1 && (await pdb.collection('users').countDocuments({ email: 'race@abc.test' })) === 1, races.map((r) => r.status).join());
  await call('POST', '/v1/app/team/invitations', { token: abcOwnerTok, body: { email: 'late@abc.test', role: 'staff' } });
  const lateToken = await outboxToken('late@abc.test');
  await pdb.collection('invitations').updateOne({ email: 'late@abc.test' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  check('D: expired invitation refused', (await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: lateToken, name: 'Late', password: 'Late-pass-123' } })).status === 400);

  // mustChangePassword.
  await pdb.collection('users').updateOne({ email: 'owner@xyz.test' }, { $set: { mustChangePassword: true } });
  const mcp = await call('GET', '/v1/app/customers', { token: xyzOwnerTok });
  const mcpMe = await call('GET', '/v1/auth/me', { token: xyzOwnerTok });
  check('D: mustChangePassword blocks business routes but allows /me', mcp.status === 403 && mcp.json.code === 'PASSWORD_CHANGE_REQUIRED' && mcpMe.status === 200 && mcpMe.json.data.mustChangePassword === true);
  const wrongCurrent = await call('POST', '/v1/auth/change-password', { token: xyzOwnerTok, body: { currentPassword: 'Not-the-password-1', newPassword: PW.changed } });
  const samePassword = await call('POST', '/v1/auth/change-password', { token: xyzOwnerTok, body: { currentPassword: PW.owner, newPassword: PW.owner } });
  const shortPassword = await call('POST', '/v1/auth/change-password', { token: xyzOwnerTok, body: { currentPassword: PW.owner, newPassword: 'short' } });
  check('D: change password refuses a wrong current password, the same password and a short one', wrongCurrent.status === 400 && samePassword.status === 400 && samePassword.json.code === 'PASSWORD_UNCHANGED' && shortPassword.status === 400);
  const noAuthChange = await call('POST', '/v1/auth/change-password', { body: { currentPassword: PW.owner, newPassword: PW.changed } });
  check('D: change password needs a signed-in user', noAuthChange.status === 401);
  const changed = await call('POST', '/v1/auth/change-password', { token: xyzOwnerTok, body: { currentPassword: PW.owner, newPassword: PW.changed } });
  const changeMail = await call('GET', `/dev/outbox?to=${encodeURIComponent('owner@xyz.test')}`, { scanSkip: true });
  const changeNotice = (changeMail.json.data ?? []).find((m: any) => m.template === 'password_changed');
  check('D: changing the password while signed in emails a security notice (other devices signed out)', !!changeNotice && changeNotice.text.includes('every other device'));
  const oldTokenAfter = await call('GET', '/v1/auth/me', { token: xyzOwnerTok });
  const oldPwLogin = await call('POST', '/v1/auth/login', { body: { email: 'owner@xyz.test', password: PW.owner } });
  const newPwLogin = await call('POST', '/v1/auth/login', { body: { email: 'owner@xyz.test', password: PW.changed } });
  check('D: after a password change the old access token stops working, the old password is refused and the new one signs in', oldTokenAfter.status === 401 && oldPwLogin.status === 401 && newPwLogin.status === 200);
  const xyzOwnerTok2 = changed.json.data?.tokens?.accessToken as string;
  check('D: after changing the password the user can work again', changed.status === 200 && (await call('GET', '/v1/app/customers', { token: xyzOwnerTok2 })).status === 200);

  // Tenant database identity and failures (cache cleared by suspend/reactivate).
  const reset = async (id: string) => {
    await call('PATCH', `/v1/platform/tenants/${id}/status`, { token: sa, body: { status: 'suspended' } });
    await call('PATCH', `/v1/platform/tenants/${id}/status`, { token: sa, body: { status: 'active' } });
  };
  const meta = abcDb.db.collection('_system.meta');
  await meta.updateOne({}, { $set: { tenantId: xyzId } });
  await reset(abcId);
  const wrongMeta = await call('GET', '/v1/app/customers', { token: rahulAbcTok });
  check('D: wrong _system.meta tenant -> 503, no data served, audited', wrongMeta.status === 503 && wrongMeta.json.code === 'WORKSPACE_UNAVAILABLE' && !!(await pdb.collection('auditlogs').findOne({ action: 'security.tenant_identity_mismatch', resourceId: abcId })));
  await meta.updateOne({}, { $set: { tenantId: abcId, environment: 'production' } });
  await reset(abcId);
  check('D: wrong _system.meta environment -> 503', (await call('GET', '/v1/app/customers', { token: rahulAbcTok })).status === 503);
  await meta.updateOne({}, { $set: { environment: 'test' } });
  const clusterDoc = await pdb.collection('atlasclusters').findOne({ tenantId: new ObjectId(abcId) });
  await pdb.collection('atlasclusters').updateOne({ _id: clusterDoc!._id }, { $set: { connectionUri: 'mongodb://127.0.0.1:1' } });
  await reset(abcId);
  const down = await call('GET', '/v1/app/customers', { token: rahulAbcTok });
  check('D: tenant database unreachable -> 503, no fallback to shared data', down.status === 503 && down.json.code === 'WORKSPACE_UNAVAILABLE');
  await pdb.collection('atlasclusters').updateOne({ _id: clusterDoc!._id }, { $set: { connectionUri: clusterDoc!.connectionUri } });
  await reset(abcId);
  check('D: recovers once the database is reachable and verified', (await call('GET', '/v1/app/customers', { token: rahulAbcTok })).status === 200);

  // Inactive membership (removed from ABC) and unauthorized permission.
  // (The suspend/reactivate resets above ended the ABC owner's session: sign in again.)
  abcOwnerTok = (await call('POST', '/v1/auth/login', { body: { email: 'owner@abc.test', password: PW.owner } })).json.data?.tokens?.accessToken;
  const team = await call('GET', '/v1/app/team', { token: abcOwnerTok });
  const rahulM = team.json.data.find((m: any) => m.userId?.email === 'rahul@shared.test');
  check('D: staff role cannot delete customers', (await call('DELETE', `/v1/app/customers/${xCustId}`, { token: rahulXyzTok })).status === 403);
  await call('DELETE', `/v1/app/team/${rahulM._id}`, { token: abcOwnerTok });
  const removed = await call('GET', '/v1/app/customers', { token: rahulAbcTok });
  check('D: removed membership -> 403 NOT_A_MEMBER; XYZ still works', removed.status === 403 && removed.json.code === 'NOT_A_MEMBER' && (await call('GET', '/v1/app/claims', { token: rahulXyzTok })).status === 200);

  // ======================= Scenario E: legacy compatibility + migration =======================
  const owner1 = await call('POST', '/v1/auth/login', { body: { email: 'owner1@insuraa.com', password: 'password123' } });
  const owner1Tok = owner1.json.data.tokens.accessToken;
  const legacyList = await call('GET', '/v1/app/customers', { token: owner1Tok });
  check('E: legacy tenant keeps working on the shared data', legacyList.status === 200 && legacyList.json.data.length === 2 && owner1.json.data.tenant.workspaceStatus === 'LEGACY_SHARED');
  const owner2 = await call('POST', '/v1/auth/login', { body: { email: 'owner2@insuraa.com', password: 'password123' } });
  const owner2List = await call('GET', '/v1/app/customers', { token: owner2.json.data.tokens.accessToken });
  const backfilled = await pdb.collection('tenants').findOne({ name: /^Client Two/ });
  check('E: pre-registry tenant is explicitly marked LEGACY_SHARED (not READY) and works', owner2List.status === 200 && backfilled?.infra?.status === 'LEGACY_SHARED');
  const staffPicker = await call('POST', '/v1/auth/login', { body: { email: 'staff@insuraa.com', password: 'password123' } });
  check('E: existing memberships and users unchanged (picker with 2 workspaces)', staffPicker.json.data?.workspaces?.length === 2);

  const clientOne = await pdb.collection('tenants').findOne({ name: /^Client One/ });
  const c1Id = clientOne!._id.toString();
  const sourceIds = (await pdb.collection('customers').find({ tenantId: clientOne!._id }).project({ _id: 1 }).toArray()).map((d) => d._id.toString()).sort();
  const prov = await call('POST', `/v1/platform/tenants/${c1Id}/provision`, { token: sa });
  check('E: legacy tenant provisioning started', prov.status === 200 && prov.json.data.jobId);
  const provisioned = await waitFor(async () => {
    const t = await pdb.collection('tenants').findOne({ _id: clientOne!._id });
    return t?.infra?.migration?.status === 'READY_TO_MIGRATE' ? t : null;
  });
  check('E: provisioned but still LEGACY_SHARED until migrated', provisioned?.infra?.status === 'LEGACY_SHARED' && (await call('GET', '/v1/app/customers', { token: owner1Tok })).json.data.length === 2);
  const migrateEnv = { ...baseEnv, PROVISIONING_MODE: 'off' };
  const dry = await runScript('src/scripts/migrateTenantData.ts', [`--tenant=${c1Id}`, '--dry-run'], migrateEnv);
  const c1Db = await tenantDb(c1Id);
  check('E: dry run reports counts and writes nothing', dry.code === 0 && /DRY RUN/.test(dry.out) && /Customer\s+source 2/.test(dry.out) && (await c1Db.db.collection('customers').countDocuments()) === 0, dry.out);
  const real = await runScript('src/scripts/migrateTenantData.ts', [`--tenant=${c1Id}`], migrateEnv);
  check('E: migration verified and switched', real.code === 0 && /VERIFIED \(switched/.test(real.out), real.out);
  const migratedIds = (await c1Db.db.collection('customers').find({}).project({ _id: 1 }).toArray()).map((d) => d._id.toString()).sort();
  check('E: same customer ids in the tenant database; source kept', JSON.stringify(migratedIds) === JSON.stringify(sourceIds) && (await pdb.collection('customers').countDocuments({ tenantId: clientOne!._id })) === 2);
  const afterSwitch = await call('GET', '/v1/app/customers', { token: owner1Tok });
  check('E: tenant now READY and served from its own database', afterSwitch.status === 200 && afterSwitch.json.data.length === 2 && (await pdb.collection('tenants').findOne({ _id: clientOne!._id }))?.infra?.status === 'READY');
  const again = await runScript('src/scripts/migrateTenantData.ts', [`--tenant=${c1Id}`], migrateEnv);
  check('E: second migration run refused (no duplicate migration)', again.code !== 0 && /already migrated|LEGACY_SHARED/.test(again.out), again.out);
  await c1Db.client.close();

  // ======================= Scenario F: capacity and failures =======================
  const orgs = await call('GET', '/v1/platform/atlas/organizations', { token: sa });
  const org = orgs.json.data.organizations[0];
  check('F: organization registered from env, secret never shown', org?.atlasOrgId === ORG && org.hasServiceAccountSecret && !JSON.stringify(orgs.json).includes(ATLAS_SECRET));
  await call('PATCH', `/v1/platform/atlas/organizations/${org.id}`, { token: sa, body: { projectSoftLimit: org.projectCount } });
  const capCo = await createClient('Capacity Co', 'owner@cap.test');
  const capId = capCo.json.data.tenant.id;
  const capJob = await waitFor(async () => {
    const r = await call('GET', '/v1/platform/provisioning/jobs?status=WAITING_CAPACITY', { token: sa });
    return r.json.data?.find((j: any) => j.tenantId === capId) ?? null;
  });
  const capWarn = await call('GET', '/v1/platform/atlas/organizations', { token: sa });
  check('F: no capacity -> WAITING_CAPACITY with a warning, nothing paid created', capJob?.errorCode === 'NO_CAPACITY' && capWarn.json.data.warnings.length > 0 && mock.clusterBodies.every((b) => JSON.stringify(b).includes('"instanceSize":"M0"')), JSON.stringify(capJob));
  const saOutbox = await call('GET', '/dev/outbox?to=superadmin@insuraa.com', { scanSkip: true });
  check('F: Super Admin notified about capacity', saOutbox.json.data.some((m: any) => m.template === 'capacity_waiting'));
  await call('PATCH', `/v1/platform/atlas/organizations/${org.id}`, { token: sa, body: { projectSoftLimit: 230 } });
  await call('POST', `/v1/platform/provisioning/jobs/${capJob.id}/retry`, { token: sa });
  check('F: after capacity is added and the job retried, the client becomes READY', !!(await waitReady(capId)));

  const recovers = async (label: string, failure: Parameters<MockAtlas['inject']>[0]) => {
    const statusBefore = mock.requests.length;
    mock.inject(failure);
    const r = await createClient(`${label} Co`, `owner@${label.toLowerCase()}.test`);
    const ready = await waitReady(r.json.data.tenant.id);
    const saw = mock.requests.slice(statusBefore).some((x) => x.status === (failure.status ?? 0)) || !!failure.delayMs;
    check(`F: ${label}: recovered automatically`, !!ready && saw);
    return r.json.data.tenant.id as string;
  };
  await recovers('RateLimit', { op: 'createProject', status: 429, retryAfterSeconds: 1 });
  await recovers('Timeout', { op: 'getCluster', delayMs: 2500 });
  await recovers('ClusterFail', { op: 'createCluster', status: 500 });
  await recovers('UserFail', { op: 'createDbUser', status: 503 });

  mock.inject({ op: 'createProject', status: 403, errorCode: 'FORBIDDEN' });
  const bad = await createClient('Forbidden Co', 'owner@forbidden.test');
  const badId = bad.json.data.tenant.id;
  const failedJob = await waitFor(async () => (await call('GET', '/v1/platform/provisioning/jobs?status=FAILED_NEEDS_REVIEW', { token: sa })).json.data?.find((j: any) => j.tenantId === badId) ?? null);
  check('F: non-retryable error -> FAILED_NEEDS_REVIEW with a safe code; tenant not READY', failedJob?.errorCode === 'ATLAS_FORBIDDEN' && (await pdb.collection('tenants').findOne({ _id: new ObjectId(badId) }))?.infra?.status === 'FAILED_NEEDS_REVIEW');
  const cleanup = await call('POST', `/v1/platform/provisioning/jobs/${failedJob.id}/cleanup`, { token: sa });
  check('F: cleanup of the failed job accepted', cleanup.status === 200 && ['PENDING', 'IN_PROGRESS', 'COMPLETED'].includes(cleanup.json.data?.cleanup?.status), JSON.stringify(cleanup.json));
  const cleaned = await waitFor(async () => {
    const r = await call('GET', '/v1/platform/provisioning/jobs?status=FAILED_NEEDS_REVIEW', { token: sa });
    const j = r.json.data?.find((x: any) => x.id === failedJob.id);
    return j && ['COMPLETED', 'FAILED'].includes(j.cleanup.status) ? j : null;
  });
  check('F: cleanup finished in the background (status COMPLETED)', cleaned?.cleanup?.status === 'COMPLETED', JSON.stringify(cleaned?.cleanup));
  await call('POST', `/v1/platform/provisioning/jobs/${failedJob.id}/retry`, { token: sa });
  check('F: retry after review -> READY', !!(await waitReady(badId)));
  check('F: no paid cluster or upgrade was ever requested', mock.clusterBodies.every((b) => JSON.stringify(b).includes('"instanceSize":"M0"')) && !mock.requests.some((r) => /tenantUpgrade|flexClusters/.test(r.path) || (r.method === 'PATCH' && r.path.includes('/clusters'))));

  // Test change (registration phase): the one-step /signup was removed. An unverified registration
  // creates nothing (no account, no company, no Atlas resources); the old endpoint is gone.
  const projectsBeforeSignup = mock.projects.size;
  const oldSignup = await call('POST', '/v1/auth/signup', { body: { companyName: 'Self Signup Co', name: 'Self Owner', email: 'owner@selfsignup.test', password: PW.owner } });
  const started = await call('POST', '/v1/auth/register/start', {
    body: { fullName: 'Self Owner', email: 'owner@selfsignup.test', password: PW.owner, companyName: 'Self Signup Co', phone: '9876543210', address: { line1: '1 Test Road', pincode: '400001', city: 'Mumbai', state: 'Maharashtra' } },
  });
  const early = await call('POST', '/v1/auth/register/complete', { body: { registrationToken: started.json.data?.registrationToken } });
  await new Promise((r) => setTimeout(r, 1500)); // give the worker time to (wrongly) pick anything up
  check(
    'F: an unverified registration creates no account, company or Atlas resources; /signup is gone',
    oldSignup.status === 404 && started.status === 201 && early.status === 400 && early.json.code === 'VERIFICATION_REQUIRED' &&
      mock.projects.size === projectsBeforeSignup && !(await pdb.collection('tenants').findOne({ name: 'Self Signup Co' })) && !(await pdb.collection('users').findOne({ email: 'owner@selfsignup.test' })),
    `${oldSignup.status} ${started.status} ${early.status} ${JSON.stringify(early.json)}`
  );


  // ======================= Scenario G: registration -> trial -> expiry -> retention -> deletion =======================
  // The whole self-service lifecycle over HTTP, with the real server, worker, lifecycle job (every
  // second here) and mock Atlas. Dates are moved in the database instead of waiting 7 and 14 days.
  const G_PW = 'Trial-pass-789';
  const gStart = await call('POST', '/v1/auth/register/start', {
    body: { fullName: 'Gita Trial', email: 'owner@trialco.test', password: G_PW, companyName: 'Trial Co', phone: '9811122233', gstNumber: '27AAPFU0939F1ZV', address: { line1: '5 Lake Road', pincode: '400001', city: 'Mumbai', state: 'Maharashtra' } },
  });
  const gToken = gStart.json.data?.registrationToken as string;
  const gEmail = await call('GET', `/dev/outbox?to=${encodeURIComponent('owner@trialco.test')}`, { scanSkip: true });
  const gLink = decodeURIComponent(gEmail.json.data?.find((m: any) => m.template === 'email_verification')?.text.match(/token=([^\s&]+)/)?.[1] ?? '');
  const gSms = await call('GET', '/dev/sms?to=9811122233', { scanSkip: true });
  const gOtp = gSms.json.data?.[0]?.text.match(/\b(\d{6})\b/)?.[1] ?? '';
  sensitiveSeen.push(gLink, gOtp);
  const gTooEarly = await call('POST', '/v1/auth/register/complete', { body: { registrationToken: gToken } });
  await call('POST', '/v1/auth/register/verify-email', { body: { token: gLink } });
  const gWrongOtp = await call('POST', '/v1/auth/register/verify-phone', { body: { registrationToken: gToken, otp: gOtp === '000000' ? '111111' : '000000' } });
  await call('POST', '/v1/auth/register/verify-phone', { body: { registrationToken: gToken, otp: gOtp } });
  const gDone = await call('POST', '/v1/auth/register/complete', { body: { registrationToken: gToken } });
  check(
    'G: registration needs email + SMS verification, then creates the company and its Admin (signed in, workspace being prepared)',
    gStart.status === 201 && gTooEarly.status === 400 && gWrongOtp.status === 400 && gDone.status === 201 && gDone.json.data?.role === 'owner' && gDone.json.data?.tenant?.lifecycleState === 'PROVISIONING',
    JSON.stringify(gDone.json).slice(0, 300)
  );
  const gId = gDone.json.data?.tenant?.id as string;
  let gOwnerTok = gDone.json.data?.tokens?.accessToken as string;
  const gReady = await waitFor(async () => {
    const me = await call('GET', '/v1/auth/me', { token: gOwnerTok });
    return me.json.data?.tenant?.lifecycleState === 'ACTIVE_TRIAL' ? me.json.data.tenant : null;
  });
  const gProject = [...mock.projects.values()].find((p) => p.name === `insuraa-test-${gId}`);
  check(
    'G: the same 10-step provisioning gives it its own project + M0 cluster; trial 7 days, 50 policies, 50 AI credits',
    !!gReady && gReady.trialDaysLeft === 7 && gReady.entitlements.policies.assigned === 50 && gReady.entitlements.aiCredits.assigned === 50 && !!gProject && gProject.tags.some((t) => t.key === 'insuraaTenant' && t.value === gId),
    JSON.stringify(gReady)
  );
  const gList = await call('GET', '/v1/platform/tenants?state=ACTIVE_TRIAL', { token: sa });
  const gRow = gList.json.data?.find((t: any) => t._id === gId);
  check('G: visible in Super Admin like any client (state, trial dates, allowances, origin)', gRow?.origin === 'registration' && gRow?.trialDaysLeft === 7 && gRow?.entitlements?.policies?.assigned === 50 && gRow?.contact?.gstVerifiedAt);

  // Work, then the policy quota (counted on create; deleting gives nothing back).
  const gCust = await call('POST', '/v1/app/customers', { token: gOwnerTok, body: { name: 'Trial Customer', email: 'tc@cust.test', phone: '9000000099' } });
  const gPol = await policy(gOwnerTok, gCust.json.data?._id, 'TRIAL/POL/1');
  await pdb.collection('tenants').updateOne({ _id: new ObjectId(gId) }, { $set: { 'entitlements.policies.used': 50 } });
  const gOver = await policy(gOwnerTok, gCust.json.data?._id, 'TRIAL/POL/2');
  check('G: policies work during the trial; the 51st is refused (POLICY_QUOTA_EXCEEDED)', gCust.status === 201 && gPol.status === 201 && gOver.status === 403 && gOver.json.code === 'POLICY_QUOTA_EXCEEDED', `${gPol.status} ${JSON.stringify(gPol.json).slice(0, 200)} ${gOver.status}`);

  // A staff member joins (invitation).
  await call('POST', '/v1/app/team/invitations', { token: gOwnerTok, body: { email: 'staff@trialco.test', role: 'staff' } });
  const gStaffJoin = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await outboxToken('staff@trialco.test'), name: 'Trial Staff', password: 'Staff-pass-123' } });
  const gStaffTok = gStaffJoin.json.data?.tokens?.accessToken as string;
  const gStaffLogin = await call('POST', '/v1/auth/login', { body: { email: 'staff@trialco.test', password: 'Staff-pass-123' } });

  // The trial ends: every user of the company is blocked at once, with tokens issued before.
  await pdb.collection('tenants').updateOne({ _id: new ObjectId(gId) }, { $set: { 'lifecycle.trialEndsAt': new Date(Date.now() - 1000) } });
  const gOwnerBlocked = await call('GET', '/v1/app/customers', { token: gOwnerTok });
  const gStaffBlocked = await call('GET', '/v1/app/policies', { token: gStaffTok });
  const gMeBlocked = await call('GET', '/v1/auth/me', { token: gOwnerTok });
  const gRefreshBlocked = await call('POST', '/v1/auth/refresh', { cookie: gStaffLogin.cookie, body: { tenantId: gId } });
  const gLoginBlocked = await call('POST', '/v1/auth/login', { body: { email: 'staff@trialco.test', password: 'Staff-pass-123' } });
  check(
    'G: trial over -> owner AND staff blocked everywhere (old tokens, /me, refresh, new login) with the trial-ended message',
    [gOwnerBlocked, gStaffBlocked, gMeBlocked, gRefreshBlocked, gLoginBlocked].every((r) => r.status === 402 && r.json.code === 'TRIAL_EXPIRED') && !gLoginBlocked.cookie,
    [gOwnerBlocked, gStaffBlocked, gMeBlocked, gRefreshBlocked, gLoginBlocked].map((r) => `${r.status}/${r.json.code}`).join(' ')
  );
  // The lifecycle job records it (retention starts), ends the sessions and emails the company and Super Admin.
  const gExpired = await waitFor(async () => {
    const t = await pdb.collection('tenants').findOne({ _id: new ObjectId(gId) });
    return t?.lifecycle?.state === 'TRIAL_EXPIRED' ? t : null;
  }, 30_000);
  // The job records the state first, then ends the sessions, then sends the emails: wait for the
  // emails (its last step) before checking them and the sessions. Times out to [] -> the check fails.
  const gMails =
    (await waitFor(async () => {
      const mails = (await call('GET', '/dev/outbox', { scanSkip: true })).json.data ?? [];
      const sent = mails.some((m: any) => m.template === 'trial_expired' && m.to === 'owner@trialco.test') && mails.some((m: any) => m.template === 'trial_expired_admin');
      return sent ? mails : null;
    }, 30_000)) ?? [];
  const gStaffSession = await call('GET', '/v1/auth/sessions', { token: gStaffTok });
  check(
    'G: the job marks TRIAL_EXPIRED with a 14-day retention, ends the sessions, emails company + Super Admin; data and project kept',
    !!gExpired && Math.round((gExpired.lifecycle.retentionEndsAt.getTime() - gExpired.lifecycle.trialEndsAt.getTime()) / 86_400_000) === 14 &&
      gStaffSession.status === 401 && gMails.some((m: any) => m.template === 'trial_expired' && m.to === 'owner@trialco.test') && gMails.some((m: any) => m.template === 'trial_expired_admin') &&
      mock.projects.has(gProject!.id),
    JSON.stringify(gExpired?.lifecycle).slice(0, 300)
  );

  // Retention over -> CLEANUP_ELIGIBLE (never deleted automatically).
  await pdb.collection('tenants').updateOne({ _id: new ObjectId(gId) }, { $set: { 'lifecycle.retentionEndsAt': new Date(Date.now() - 1000) } });
  const gEligible = await waitFor(async () => ((await pdb.collection('tenants').findOne({ _id: new ObjectId(gId) }))?.lifecycle?.state === 'CLEANUP_ELIGIBLE' ? true : null), 30_000);
  await sleep(2500); // a few more job and worker runs: still nothing deleted
  check('G: after the retention period -> CLEANUP_ELIGIBLE; nothing is deleted without a Super Admin', !!gEligible && mock.projects.has(gProject!.id) && (await pdb.collection('tenants').findOne({ _id: new ObjectId(gId) }))?.lifecycle?.state === 'CLEANUP_ELIGIBLE');

  // Test change (audit fix #11): deletion re-checks the 14 days from the trial END DATE, not only the
  // stored state. Moving only the stored retention end (as above) is refused; the trial end is then
  // moved back 15 days too, as if the 14 days had really passed.
  const gTooSoon = await call('POST', `/v1/platform/tenants/${gId}/deletion`, { token: sa, body: { confirmName: 'trial co' } });
  check('G: deletion refused while 14 days since the trial end have not passed (re-checked on the backend)', gTooSoon.status === 409 && gTooSoon.json.code === 'RETENTION_NOT_ENDED', JSON.stringify(gTooSoon.json));
  await pdb.collection('tenants').updateOne({ _id: new ObjectId(gId) }, { $set: { 'lifecycle.trialEndsAt': new Date(Date.now() - 15 * 86_400_000) } });

  // Super Admin deletes it: typed name required; progress; only this client's resources.
  const gWrongName = await call('POST', `/v1/platform/tenants/${gId}/deletion`, { token: sa, body: { confirmName: 'Not Trial Co' } });
  const gDelete = await call('POST', `/v1/platform/tenants/${gId}/deletion`, { token: sa, body: { confirmName: 'trial co' } });
  const gDeleted = await waitFor(async () => {
    const d = await call('GET', `/v1/platform/tenants/${gId}`, { token: sa });
    return d.json.data?.lifecycle?.state === 'DELETED' ? d.json.data : null;
  }, 60_000);
  const abcStillWorks = await call('GET', '/v1/app/customers', { token: (await call('POST', '/v1/auth/login', { body: { email: 'owner@abc.test', password: PW.owner } })).json.data?.tokens?.accessToken });
  check(
    'G: Super Admin deletion (typed name) removes the project, cluster, records and accounts; other clients keep working',
    gWrongName.status === 400 && gWrongName.json.code === 'CONFIRMATION_MISMATCH' && gDelete.status === 200 && !!gDeleted &&
      !mock.projects.has(gProject!.id) && ![...mock.clusters.values()].some((c) => c.groupId === gProject!.id) &&
      !(await pdb.collection('atlasprojects').findOne({ tenantId: new ObjectId(gId) })) && !(await pdb.collection('memberships').findOne({ tenantId: new ObjectId(gId) })) &&
      !(await pdb.collection('users').findOne({ email: 'staff@trialco.test' })) && abcStillWorks.status === 200 &&
      !!(await pdb.collection('auditlogs').findOne({ action: 'tenant.deleted', resourceId: gId })),
    JSON.stringify(gDeleted?.lifecycle?.deletion)
  );
  const gAgain = await call('POST', '/v1/auth/register/start', {
    body: { fullName: 'Gita Trial', email: 'owner@trialco.test', password: G_PW, companyName: 'Trial Co Again', phone: '9811122233', address: { line1: '5 Lake Road', pincode: '400001', city: 'Mumbai', state: 'Maharashtra' } },
  });
  // Test change (audit fix #8): the mobile number is checked first now; the email alone no longer
  // gives an error (that revealed accounts): it gets a notice and can never complete.
  const gAgainEmail = await call('POST', '/v1/auth/register/start', {
    body: { fullName: 'Gita Trial', email: 'owner@trialco.test', password: G_PW, companyName: 'Trial Co Again', phone: '9811122299', address: { line1: '5 Lake Road', pincode: '400001', city: 'Mumbai', state: 'Maharashtra' } },
  });
  const gAgainMail = await call('GET', `/dev/outbox?to=${encodeURIComponent('owner@trialco.test')}`, { scanSkip: true });
  const gAgainComplete = await call('POST', '/v1/auth/register/complete', { body: { registrationToken: gAgainEmail.json.data?.registrationToken } });
  check(
    'G: one trial per email/mobile/GST even after deletion',
    gAgain.status === 409 && gAgain.json.code === 'PHONE_ALREADY_REGISTERED' && gAgainEmail.status === 201 && gAgainMail.json.data?.[0]?.template === 'registration_notice' && gAgainComplete.status === 400,
    JSON.stringify(gAgain.json)
  );
  // Audit fixes #1 and #12 over HTTP: a deleted client can never be provisioned again, and its
  // deletion trail (every step) is readable by the Super Admin.
  const gProvisionAgain = await call('POST', `/v1/platform/tenants/${gId}/provision`, { token: sa });
  const gTrail = await call('GET', `/v1/platform/tenants/${gId}/audit?category=deletion`, { token: sa });
  const gTrailActions: string[] = (gTrail.json.data ?? []).map((e: { action: string }) => e.action);
  check(
    'G: a deleted client cannot be provisioned again; its deletion audit trail lists every step',
    gProvisionAgain.status === 409 && gProvisionAgain.json.code === 'PROVISIONING_NOT_ALLOWED' && gTrail.status === 200 &&
      gTrailActions.includes('tenant.deletion.requested') && gTrailActions.includes('tenant.deleted') && gTrailActions.filter((a) => a === 'tenant.deletion.step_completed').length >= 8,
    `${gProvisionAgain.status} ${JSON.stringify(gProvisionAgain.json)} ${gTrailActions.join(',')}`
  );
  gOwnerTok = '';

  // ======================= secret scan =======================
  const secrets = [ATLAS_SECRET, ENC_KEY, JWT_SECRET, JWT_REFRESH_SECRET, PW.owner, PW.rahul, PW.changed, 'Trial-pass-789', 'Staff-pass-123', ...sensitiveSeen.filter(Boolean)];
  const allResponses = responses.join('\n');
  check('D: no secrets, passwords or invitation tokens in API responses', secrets.every((s) => !allResponses.includes(s)) && !/mongodb(\+srv)?:\/\/[^\s"]*@/.test(allResponses));
  check('D: no secrets, passwords or invitation tokens in server logs', secrets.every((s) => !serverLog.includes(s)) && !/mongodb(\+srv)?:\/\/[^\s"<]*:[^\s"@<]+@/.test(serverLog));

  await abcDb.client.close();
  await xyzDb.client.close();
} catch (e) {
  console.error(e);
  failures++;
} finally {
  console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nALL PASSED (${passes} checks)`);
  if (process.platform === 'win32') {
    try {
      execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' });
    } catch {
      /* already gone */
    }
  } else {
    server.kill('SIGTERM');
  }
  await db.close().catch(() => undefined);
  await mock.stop();
  await rs.stop();
  process.exit(failures ? 1 : 0);
}
