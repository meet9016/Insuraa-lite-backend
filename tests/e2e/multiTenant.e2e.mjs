/**
 * End-to-end HTTP test of the multi-tenant backend (npm run test:e2e).
 *
 * Starts its OWN in-memory MongoDB replica set, seeds it with the demo data, starts the real
 * server on port 5055 and calls the API like the frontends would: login and workspace picker,
 * tenant isolation, roles, signup trial, plan limits, token scopes, trial expiry (402),
 * plan activation, suspension, member removal, blocked users and refresh.
 *
 * It sets NODE_ENV=test, so config/env.ts does not load .env: it can never read the real
 * PLATFORM_MONGODB_URI or Atlas credentials, and cannot touch a real database.
 * Prints PASS/FAIL per check and exits non-zero on any failure.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5055;
const base = `http://localhost:${PORT}/api`;

// Refuse to run if something already answers on the test port (e.g. a server left over
// from an interrupted run): its answers would come from a different database.
try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it and retry.`);
  process.exit(1);
} catch {
  // nothing listening: good
}

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('insuraa_platform_e2e_test');
// PINCODE_PROVIDER=disabled: registration never calls the internet (format check only).
// AUTH_RATE_LIMIT_MAX_REQUESTS: registration adds several auth requests from this one test IP.
const env = { ...process.env, PLATFORM_MONGODB_URI: uri, PORT: String(PORT), NODE_ENV: 'test', APP_ENV: 'test', JWT_EXPIRES_IN: '15m', RUN_JOBS: 'false', PINCODE_PROVIDER: 'disabled', AUTH_RATE_LIMIT_MAX_REQUESTS: '1000' };

// Run the seed WITHOUT blocking this process: the in-memory mongod's log pipe is read by
// this event loop, and a blocking execSync lets that pipe fill up and stall mongod.
await new Promise((resolve, reject) => {
  const seed = spawn('npx', ['tsx', 'src/scripts/seed.ts'], { cwd: backend, env, shell: true, stdio: 'inherit' });
  seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited with ${code}`))));
});

const server = spawn('npx', ['tsx', 'src/server.ts'], { cwd: backend, env, shell: true });
server.stdout.on('data', () => {});
server.stderr.on('data', (d) => process.stderr.write(d));
for (let i = 0; i < 60; i++) {
  try { await fetch(`${base}/health`); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
}

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`);
  if (!cond) failures++;
};
// Like the frontend: a tenant token's requests carry X-Tenant-Id = the tenant the tab shows
// (here: the tenant inside the token). Cookies (the refresh cookie) can be passed explicitly.
const tidOf = (token) => {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid;
  } catch {
    return undefined;
  }
};
const call = async (method, path, { token, body, cookie, headers = {} } = {}) => {
  const tid = token ? tidOf(token) : undefined;
  const res = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(tid ? { 'X-Tenant-Id': tid } : {}),
      ...(cookie ? { Cookie: cookie, 'X-CSRF-Protection': '1' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  const setCookie = res.headers.getSetCookie?.() ?? [];
  return { status: res.status, json, cookie: setCookie.map((c) => c.split(';')[0]).join('; ') };
};
/** Latest invitation link sent to `to` (development outbox), as its token. */
/** Company registration over HTTP: start -> email link + SMS code (dev outboxes) -> complete. */
const register = async ({ companyName, name, email, password, phone }) => {
  const start = await call('POST', '/v1/auth/register/start', {
    body: { fullName: name, email, password, companyName, phone, address: { line1: '1 Test Road', pincode: '400001', city: 'Mumbai', state: 'Maharashtra' } },
  });
  if (start.status !== 201) return start;
  const mail = await fetch(`${base}/dev/outbox?to=${encodeURIComponent(email)}`).then((x) => x.json());
  const emailToken = decodeURIComponent(mail.data.find((m) => m.template === 'email_verification').text.match(/token=([^\s&]+)/)[1]);
  await call('POST', '/v1/auth/register/verify-email', { body: { token: emailToken } });
  const sms = await fetch(`${base}/dev/sms?to=${phone}`).then((x) => x.json());
  const otp = sms.data[0].text.match(/\b(\d{6})\b/)[1];
  await call('POST', '/v1/auth/register/verify-phone', { body: { registrationToken: start.json.data.registrationToken, otp } });
  return call('POST', '/v1/auth/register/complete', { body: { registrationToken: start.json.data.registrationToken } });
};

const inviteTokenFor = async (to) => {
  const r = await fetch(`${base}/dev/outbox?to=${encodeURIComponent(to)}`).then((x) => x.json());
  const text = r.data?.find((m) => m.template === 'invitation' || m.template === 'invitation_reminder')?.text ?? '';
  return decodeURIComponent(text.match(/invite\?token=([^\s]+)/)?.[1] ?? '');
};

try {
  // Owner with one tenant lands straight in the app
  const o1 = await call('POST', '/v1/auth/login', { body: { email: 'owner1@insuraa.com', password: 'password123' } });
  check('owner1 login → next=app', o1.json.data?.next === 'app', JSON.stringify(o1.json));
  const t1 = o1.json.data.tokens.accessToken;
  // Test change (lifecycle phase): reads the new lifecycle state instead of the old status field.
  check('owner1 tenant is active (paid)', o1.json.data.tenant.lifecycleState === 'ACTIVE_PAID');

  // Shared staff gets the picker
  const s = await call('POST', '/v1/auth/login', { body: { email: 'staff@insuraa.com', password: 'password123' } });
  check('staff login → select_tenant with 2 workspaces', s.json.data?.next === 'select_tenant' && s.json.data.workspaces.length === 2, JSON.stringify(s.json));
  const ws = s.json.data.workspaces;
  const two = ws.find((w) => w.name.startsWith('Client Two'));
  const one = ws.find((w) => w.name.startsWith('Client One'));
  const sel = await call('POST', '/v1/auth/select-tenant', { body: { selectionToken: s.json.data.selectionToken, tenantId: two.tenantId } });
  check('staff selects Client Two', sel.status === 200 && sel.json.data.tenant.id === two.tenantId, JSON.stringify(sel.json));
  const staffTok = sel.json.data.tokens.accessToken;

  // Isolation: each tenant sees only its own customers
  const c1 = await call('GET', '/v1/app/customers', { token: t1 });
  check('Client One sees 2 customers', c1.json.data?.length === 2, JSON.stringify(c1.json));
  const c2 = await call('GET', '/v1/app/customers', { token: staffTok });
  check('Client Two sees 2 customers', c2.json.data?.length === 2);
  const otherId = c1.json.data[0]._id;
  const leak = await call('GET', `/v1/app/customers/${otherId}`, { token: staffTok });
  check('Client Two cannot read Client One customer by id', leak.status === 404, String(leak.status));
  const leakDel = await call('DELETE', `/v1/app/customers/${otherId}`, { token: staffTok });
  check('Client Two cannot delete Client One customer', leakDel.status === 403 || leakDel.status === 404, String(leakDel.status));

  // Same email allowed in different tenants, duplicate within one tenant refused
  const dup = await call('POST', '/v1/app/customers', { token: t1, body: { name: 'Dup', email: 'aarav.patel@example.com', phone: '+91 9000000000' } });
  check('duplicate email in same tenant → 409', dup.status === 409, String(dup.status));

  // Roles: staff cannot delete (manager+)
  const mine = c2.json.data[0]._id;
  const staffDel = await call('DELETE', `/v1/app/customers/${mine}`, { token: staffTok });
  check('staff cannot delete customer (role)', staffDel.status === 403, String(staffDel.status));

  // Switch tenant
  const sw = await call('POST', '/v1/auth/switch-tenant', { token: staffTok, body: { tenantId: one.tenantId } });
  check('staff switches to Client One', sw.status === 200 && sw.json.data.tenant.id === one.tenantId, JSON.stringify(sw.json));

  // /me
  const me = await call('GET', '/v1/auth/me', { token: staffTok });
  check('/me returns tenant, role, 2 workspaces', me.json.data?.role === 'staff' && me.json.data.workspaces.length === 2, JSON.stringify(me.json));

  // Registration → trial.
  // Test change (registration phase): the one-step POST /signup was replaced by verified registration
  // (email link + SMS code, dev outboxes). Provisioning is off in this test, so the company is ready
  // at once on the shared database with its 7-day trial; the same duplicate rules are checked.
  const su = await register({ companyName: 'New Co', name: 'New Owner', email: 'new@co.in', password: 'password123', phone: '9876500001' });
  check('registration creates a company on a 7-day trial', su.status === 201 && su.json.data.tenant.lifecycleState === 'ACTIVE_TRIAL' && su.json.data.tenant.trialDaysLeft === 7 && su.json.data.tenant.entitlements.policies.assigned === 50, JSON.stringify(su.json));
  let newTok = su.json.data.tokens.accessToken;
  // Test change (audit fix #8): registration no longer reveals whether an email has an account or
  // used its trial, and never checks a password. Every start gets the same answer; the email address
  // itself gets a notice (trial used) or the link (only its owner can continue).
  const startBody = (email, password, phone, companyName) => ({ body: { fullName: 'X Y', email, password, companyName, phone, address: { line1: '1 Test Road', pincode: '400001', city: 'Mumbai', state: 'Maharashtra' } } });
  const fresh = await call('POST', '/v1/auth/register/start', startBody('fresh@co.in', 'password123', '9876500004', 'Fresh Co'));
  const su2 = await call('POST', '/v1/auth/register/start', startBody('new@co.in', 'password123', '9876500002', 'Again Co'));
  const su2Mail = await fetch(`${base}/dev/outbox?to=${encodeURIComponent('new@co.in')}`).then((x) => x.json());
  const su2Complete = await call('POST', '/v1/auth/register/complete', { body: { registrationToken: su2.json.data?.registrationToken } });
  const keysOf = (r) => Object.keys(r.json.data ?? {}).sort().join(',');
  check('second trial with the same email: same answer as anyone, the address gets a notice, never completes',
    su2.status === 201 && keysOf(su2) === keysOf(fresh) && su2Mail.data[0]?.template === 'registration_notice' && su2Complete.status === 400 && su2Complete.json.code === 'VERIFICATION_REQUIRED', JSON.stringify(su2.json));
  const hijack = await call('POST', '/v1/auth/register/start', startBody('staff@insuraa.com', 'wrongpass1', '9876500003', 'Evil'));
  const hijackComplete = await call('POST', '/v1/auth/register/complete', { body: { registrationToken: hijack.json.data?.registrationToken } });
  // (A new start for the same email replaces the unfinished one, so this comes after the completion attempt.)
  const hijackRight = await call('POST', '/v1/auth/register/start', startBody('staff@insuraa.com', 'password123', '9876500005', 'Evil 2'));
  check('someone else\'s email: no account discovery or password test (wrong and right password answer alike), and it cannot be completed',
    hijack.status === 201 && hijackRight.status === 201 && keysOf(hijack) === keysOf(fresh) && keysOf(hijackRight) === keysOf(fresh) && hijackComplete.status === 400 && hijackComplete.json.code === 'VERIFICATION_REQUIRED', JSON.stringify(hijack.json));
  const staffStillLogsIn = await call('POST', '/v1/auth/login', { body: { email: 'staff@insuraa.com', password: 'password123' } });
  check('the existing user still logs in normally', staffStillLogsIn.status === 200, JSON.stringify(staffStillLogsIn.json));
  const samePhone = await register({ companyName: 'Phone Co', name: 'P Q', email: 'phone@co.in', password: 'password123', phone: '9876500001' });
  check('second trial with the same mobile number refused', samePhone.status === 409 && samePhone.json.code === 'PHONE_ALREADY_REGISTERED', JSON.stringify(samePhone.json));

  // Audit fix #7: per-IP limits on registration (REGISTRATION_START_LIMIT_PER_HOUR = 10 here) and on
  // the status / pincode lookups (300 per 15 minutes).
  let startLimited = null;
  for (let i = 0; i < 12 && !startLimited; i++) {
    const r = await call('POST', '/v1/auth/register/start', startBody(`limit${i}@co.in`, 'password123', `97000000${String(10 + i)}`, `Limit Co ${i}`));
    if (r.status === 429) startLimited = r;
  }
  check('registration starts are rate limited per IP', startLimited?.json?.code === 'RATE_LIMITED', JSON.stringify(startLimited?.json));
  let lookupLimited = null;
  for (let i = 0; i < 310 && !lookupLimited; i++) {
    const r = await call('GET', '/v1/auth/register/pincode/400001');
    if (r.status === 429) lookupLimited = r;
  }
  check('pincode lookups are rate limited per IP', lookupLimited?.json?.code === 'RATE_LIMITED', JSON.stringify(lookupLimited?.json));

  // Team (updated in the master implementation: people are invited and must accept; no direct
  // add, no temporary passwords). Existing user (shared staff) joins New Co with their own login.
  const add = await call('POST', '/v1/app/team/invitations', { token: newTok, body: { email: 'staff@insuraa.com', role: 'staff' } });
  const acceptExisting = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'existing', token: await inviteTokenFor('staff@insuraa.com'), email: 'staff@insuraa.com', password: 'password123' } });
  check('inviting an existing user: membership only after acceptance, no new account', add.status === 201 && !add.json.data.temporaryPassword && acceptExisting.status === 200, JSON.stringify(acceptExisting.json));
  const add2 = await call('POST', '/v1/app/team/invitations', { token: newTok, body: { email: 'fresh@co.in', role: 'viewer' } });
  const acceptNew = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await inviteTokenFor('fresh@co.in'), name: 'Fresh Person', password: 'fresh-pass-123' } });
  check('inviting a new person: no temporary password; they set their own', add2.status === 201 && !('temporaryPassword' in add2.json.data) && acceptNew.status === 200, JSON.stringify(acceptNew.json));
  await call('POST', '/v1/app/team/invitations', { token: newTok, body: { email: 'fourth@co.in', role: 'viewer' } });
  const add3 = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await inviteTokenFor('fourth@co.in'), name: 'Fourth', password: 'fourth-pass-123' } });
  check('trial user limit (3) enforced', add3.status === 403 && add3.json.code === 'PLAN_LIMIT_REACHED', JSON.stringify(add3.json));

  // Super admin
  const sa = await call('POST', '/v1/platform/auth/login', { body: { email: 'superadmin@insuraa.com', password: 'password123' } });
  check('super admin login', sa.status === 200);
  const saTok = sa.json.data.tokens.accessToken;
  const saOnApp = await call('GET', '/v1/app/customers', { token: saTok });
  check('platform token rejected on /app', saOnApp.status === 403, String(saOnApp.status));
  const appOnPlatform = await call('GET', '/v1/platform/tenants', { token: t1 });
  check('tenant token rejected on /platform', appOnPlatform.status === 403, String(appOnPlatform.status));
  const list = await call('GET', '/v1/platform/tenants', { token: saTok });
  check('super admin lists 3 tenants', list.json.data?.length === 3, JSON.stringify(list.json).slice(0, 300));
  const newCo = list.json.data.find((t) => t.name === 'New Co');

  // Expire New Co's trial → the whole company is blocked at once, with the token issued before.
  // Test change (lifecycle phase): expiry is now company-wide and complete. The earlier exceptions
  // (billing page and /me stayed reachable so the owner could pay) are gone: online payment is a
  // later phase, so every endpoint answers 402 TRIAL_EXPIRED with the contact message.
  {
    const c = await MongoClient.connect(uri);
    await c.db().collection('tenants').updateOne({ name: 'New Co' }, { $set: { 'lifecycle.trialEndsAt': new Date(Date.now() - 1000) } });
    await c.close();
  }
  const blocked = await call('GET', '/v1/app/customers', { token: newTok });
  check('expired trial → 402 TRIAL_EXPIRED (old access token)', blocked.status === 402 && blocked.json.code === 'TRIAL_EXPIRED', JSON.stringify(blocked.json));
  const billing = await call('GET', '/v1/app/billing', { token: newTok });
  check('billing also blocked when expired', billing.status === 402);
  const meExp = await call('GET', '/v1/auth/me', { token: newTok });
  check('/me also blocked when expired', meExp.status === 402 && meExp.json.code === 'TRIAL_EXPIRED');
  const loginExp = await call('POST', '/v1/auth/login', { body: { email: 'new@co.in', password: 'password123' } });
  check('login refused with the trial-ended message, no session', loginExp.status === 402 && loginExp.json.code === 'TRIAL_EXPIRED' && !loginExp.cookie, JSON.stringify(loginExp.json));

  // Super admin assigns plan → active, trial data kept
  const plans = await call('GET', '/v1/platform/plans', { token: saTok });
  const starter = plans.json.data.find((p) => p.code === 'starter_monthly');
  const assign = await call('POST', `/v1/platform/tenants/${newCo._id}/assign-plan`, { token: saTok, body: { planId: starter._id, amountInPaise: 99900, note: 'UPI' } });
  check('assign plan', assign.status === 200, JSON.stringify(assign.json));
  const after = await call('GET', '/v1/app/customers', { token: newTok });
  check('after purchase app works again (same client, same data)', after.status === 200);
  const detail = await call('GET', `/v1/platform/tenants/${newCo._id}`, { token: saTok });
  check('detail shows ACTIVE_PAID, convertedAt + 1 payment', detail.json.data?.lifecycle.state === 'ACTIVE_PAID' && !!detail.json.data?.lifecycle.convertedAt && detail.json.data.payments.length === 1, JSON.stringify(detail.json).slice(0, 400));

  // Suspend → the whole company is blocked.
  // Test change (lifecycle phase): suspending now also ENDS the sessions of company users who have
  // no other usable company, so the old token is refused as a revoked session (401) instead of the
  // earlier 403; a new login gets 403 ACCOUNT_SUSPENDED (code renamed from TENANT_SUSPENDED).
  await call('PATCH', `/v1/platform/tenants/${newCo._id}/status`, { token: saTok, body: { status: 'suspended', reason: 'test' } });
  const susp = await call('GET', '/v1/app/customers', { token: newTok });
  check('suspended tenant: old token refused (session ended)', susp.status === 401 && susp.json.code === 'SESSION_REVOKED', JSON.stringify(susp.json));
  const suspLogin = await call('POST', '/v1/auth/login', { body: { email: 'new@co.in', password: 'password123' } });
  check('suspended tenant: login → 403 ACCOUNT_SUSPENDED', suspLogin.status === 403 && suspLogin.json.code === 'ACCOUNT_SUSPENDED', JSON.stringify(suspLogin.json));
  const re = await call('PATCH', `/v1/platform/tenants/${newCo._id}/status`, { token: saTok, body: { status: 'active' } });
  check('reactivate returns to paid (has subscription)', re.json.data?.lifecycleState === 'ACTIVE_PAID', JSON.stringify(re.json));
  newTok = (await call('POST', '/v1/auth/login', { body: { email: 'new@co.in', password: 'password123' } })).json.data?.tokens?.accessToken;

  // Removing staff from a tenant cuts access with the old token
  const team = await call('GET', '/v1/app/team', { token: newTok });
  const staffM = team.json.data.find((m) => m.userId.email === 'staff@insuraa.com');
  const staffInNewCo = await call('POST', '/v1/auth/switch-tenant', { token: staffTok, body: { tenantId: newCo._id } });
  const staffNewCoTok = staffInNewCo.json.data?.tokens?.accessToken;
  check('staff can enter New Co before removal', staffInNewCo.status === 200 && !!staffNewCoTok, JSON.stringify(staffInNewCo.json));
  await call('DELETE', `/v1/app/team/${staffM._id}`, { token: newTok });
  const oldTokenAfterRemoval = await call('GET', '/v1/app/customers', { token: staffNewCoTok });
  check('token issued before removal stops working (403 NOT_A_MEMBER)', oldTokenAfterRemoval.status === 403 && oldTokenAfterRemoval.json.code === 'NOT_A_MEMBER', JSON.stringify(oldTokenAfterRemoval.json));
  const sNew = await call('POST', '/v1/auth/switch-tenant', { token: staffTok, body: { tenantId: newCo._id } });
  check('removed member cannot switch into tenant', sNew.status === 403, String(sNew.status));

  // Block user → existing token dies
  const users = await call('GET', '/v1/platform/users?search=staff@insuraa.com', { token: saTok });
  await call('PATCH', `/v1/platform/users/${users.json.data[0]._id}/status`, { token: saTok, body: { status: 'blocked' } });
  const dead = await call('GET', '/v1/auth/me', { token: staffTok });
  check('blocked user token rejected', dead.status === 401 || dead.status === 403, String(dead.status));

  // Refresh keeps tenant (updated: the refresh token is only in the httpOnly cookie now)
  const rf = await call('POST', '/v1/auth/refresh', { cookie: o1.cookie, body: { tenantId: o1.json.data.tenant.id } });
  check('refresh issues new tokens', rf.status === 200 && !!rf.json.data.tokens?.accessToken && !rf.json.data.tokens.refreshToken, JSON.stringify(rf.json));

  // ---- Regression checks added in the 2026-10-29 review ----
  const c1Id = o1.json.data.tenant.id;
  const injected = await call('POST', '/v1/app/customers', {
    token: (await call('POST', '/v1/auth/login', { body: { email: 'owner2@insuraa.com', password: 'password123' } })).json.data.tokens.accessToken,
    body: { name: 'Injected', email: 'injected@example.com', phone: '+91 9111111111', tenantId: c1Id },
  });
  check('tenantId in request body is ignored', injected.status === 201 && injected.json.data.tenantId !== c1Id, JSON.stringify(injected.json));
  const c1After = await call('GET', '/v1/app/customers?search=Injected', { token: t1 });
  check('injected customer not visible to Client One', c1After.json.data?.length === 0, JSON.stringify(c1After.json));
  const badQuery = await call('GET', '/v1/app/customers?limit=abc', { token: t1 });
  check('invalid list query → 400 (not 500)', badQuery.status === 400, String(badQuery.status));
  const noSwagger = await fetch(`http://localhost:${PORT}/api-docs`);
  check('Swagger UI route removed (/api-docs → 404)', noSwagger.status === 404, String(noSwagger.status));
  const noSwaggerJson = await fetch(`http://localhost:${PORT}/api-docs.json`);
  check('OpenAPI JSON route removed (/api-docs.json → 404)', noSwaggerJson.status === 404, String(noSwaggerJson.status));
  const noToken = await call('GET', '/v1/app/customers');
  check('no token on /app → 401', noToken.status === 401, String(noToken.status));
  const selectTokenAsAccess = await call('GET', '/v1/app/customers', { token: s.json.data.selectionToken });
  check('selection token cannot be used as access token', selectTokenAsAccess.status === 401, String(selectTokenAsAccess.status));
  const ownerRemove = await call('GET', '/v1/app/team', { token: t1 });
  const ownerM = ownerRemove.json.data.find((m) => m.role === 'owner');
  const delOwner = await call('DELETE', `/v1/app/team/${ownerM._id}`, { token: t1 });
  check('owner cannot be removed', delOwner.status === 400, String(delOwner.status));
  // Test change (lifecycle phase): the client list filter is now ?state=<lifecycle state> (was ?status=).
  const platformList = await call('GET', '/v1/platform/tenants?state=bogus', { token: saTok });
  check('invalid platform query → 400', platformList.status === 400, String(platformList.status));

  const dash = await call('GET', '/v1/platform/dashboard', { token: saTok });
  check('dashboard', dash.status === 200 && dash.json.data.mrrInPaise > 0, JSON.stringify(dash.json));
} catch (e) {
  console.error(e);
  failures++;
} finally {
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  // Kill the whole process tree (npx → tsx → node). On Windows, killing the parent first
  // would orphan the server and leave it listening on the test port.
  if (process.platform === 'win32') {
    try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  } else {
    server.kill('SIGTERM');
  }
  await rs.stop();
  process.exit(failures ? 1 : 0);
}
