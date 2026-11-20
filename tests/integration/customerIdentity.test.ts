/**
 * Insuraa Customer app — Phase 1 (customer identity & sessions), over real HTTP.
 *
 * Starts the real Express app in-process on a random port against an in-memory replica set
 * (PROVISIONING_MODE=off: shared-database clients), and walks the documented flows:
 *   staff invites an existing customer -> email OTP -> password -> signed in (no duplicate customer)
 *   login / refresh (rotation, mobile grace re-rotation, reuse detection) / sessions / logout(-all)
 *   one account linked to several agencies; switching; one suspended agency doesn't block another
 *   security: customer tokens refused by staff/platform/portal routes and vice versa; forged / foreign
 *   links refused; strict bodies; staff revocation, customer deletion and merge rules; fail-closed
 *   staff helpers; existing staff login and portal keep working.
 * Emails (invitation, OTP) are read from the development outbox.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import jwt from 'jsonwebtoken';

let rs: MongoMemoryReplSet;
let server: Server;
let base = '';
const GRACE_MS = 400;

const m = {} as {
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  CustomerAccount: typeof import('../../src/modules/platform/customerAccounts/customerAccount.model.js').CustomerAccount;
  CustomerLink: typeof import('../../src/modules/platform/customerAccounts/customerLink.model.js').CustomerLink;
  outbox: typeof import('../../src/modules/platform/email/email.service.js').outbox;
  ctx: typeof import('../../src/core/context/requestContext.js');
  legacyModels: typeof import('../../src/core/db/tenantModels.js').legacyModels;
  policyAccess: typeof import('../../src/modules/tenant/policies/policyAccess.js');
  customerAccess: typeof import('../../src/modules/tenant/customers/customerAccess.js');
  jwtLib: typeof import('../../src/core/auth/jwt.js');
  env: typeof import('../../src/config/env.js').env;
};

// ---------- helpers ----------

interface Res {
  status: number;
  json: { success?: boolean; code?: string; message?: string; data?: any; errors?: any };
}
const tidOf = (token?: string) => {
  try {
    return token ? (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid as string | undefined) : undefined;
  } catch {
    return undefined;
  }
};
/** Staff calls carry X-Tenant-Id like the web app; customer calls never do. */
const call = async (method: string, path: string, opts: { token?: string; body?: unknown; staff?: boolean; headers?: Record<string, string> } = {}): Promise<Res> => {
  const tid = opts.staff ? tidOf(opts.token) : undefined;
  const r = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(tid ? { 'X-Tenant-Id': tid } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Res['json'] };
};
const device = { platform: 'android', appVersion: '1.0.0', deviceName: 'Test Phone' };
const PASSWORD = 'Secure#2026';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const mails = (to: string, template: string) => m.outbox.messages.filter((x) => x.to === to && x.template === template);
const lastMail = (to: string, template: string) => {
  const list = mails(to, template);
  assert.ok(list.length, `expected a ${template} email to ${to}`);
  return list[list.length - 1];
};
const invitationFrom = (to: string) => {
  const text = lastMail(to, 'customer_invitation').text;
  const token = text.match(/app-invite\/([A-Za-z0-9_-]+)/)?.[1];
  const code = text.match(/\b([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{2})\b/)?.[1];
  assert.ok(token && code, 'invitation email carries a link token and a code');
  return { token: token!, code: code! };
};
const otpFrom = (to: string, template = 'customer_otp') => lastMail(to, template).text.match(/\b(\d{6})\b/)![1];

let seq = 0;
const agency = async (name: string) => {
  const email = `owner${++seq}@agency.test`;
  const { tenant } = await m.ctx.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: name, owner: { name: `Owner ${seq}`, email, password: 'password123' }, enforceSingleTrial: false }));
  const login = await call('POST', '/v1/auth/login', { body: { email, password: 'password123' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  return { tenant, ownerEmail: email, staffToken: login.json.data.tokens.accessToken as string, ownerId: login.json.data.user._id as string };
};
const customerIn = (tenantId: Types.ObjectId, data: { name: string; email?: string; phone?: string }, by: string) =>
  m.ctx.runWithContext({ tenantId, models: m.legacyModels(), permissions: [] }, () => m.legacyModels().Customer.create({ name: data.name, email: data.email, phone: data.phone ?? '9876543210', createdBy: new Types.ObjectId(by) }));

const invite = (staffToken: string, customerId: Types.ObjectId | string, body: Record<string, unknown> = {}) =>
  call('POST', `/v1/app/customers/${customerId}/app-invitations`, { token: staffToken, staff: true, body });

/** Full activation of a NEW account through the API. Returns the sign-in result. */
const activate = async (staffToken: string, customerId: Types.ObjectId, email: string, name = 'Priya Shah') => {
  const inv = await invite(staffToken, customerId);
  assert.equal(inv.status, 201, JSON.stringify(inv.json));
  const { token } = invitationFrom(email);
  const otp = await call('POST', '/v1/customer/auth/invitations/otp', { body: { token } });
  assert.equal(otp.status, 200, JSON.stringify(otp.json));
  const accepted = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp: otpFrom(email), password: PASSWORD, name, language: 'en', device } });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  return accepted.json.data;
};

// ---------- setup ----------

let A: Awaited<ReturnType<typeof agency>>;
let B: Awaited<ReturnType<typeof agency>>;
const priya = 'priya.shah@example.com';
const ravi = 'ravi.mehta@example.com';
let cA1: Types.ObjectId; // Priya at agency A
let cA2: Types.ObjectId; // Ravi at agency A
let cB1: Types.ObjectId; // Priya at agency B
let cMasked: Types.ObjectId;
let priyaSignIn: any;

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_custid_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    SESSION_ROTATION_GRACE_MS: String(GRACE_MS),
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RUN_JOBS: 'false',
    CUSTOMER_APP_LINK_BASE: 'https://app.example.test',
  });
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.CustomerAccount = (await import('../../src/modules/platform/customerAccounts/customerAccount.model.js')).CustomerAccount;
  m.CustomerLink = (await import('../../src/modules/platform/customerAccounts/customerLink.model.js')).CustomerLink;
  m.outbox = (await import('../../src/modules/platform/email/email.service.js')).outbox;
  m.ctx = await import('../../src/core/context/requestContext.js');
  m.legacyModels = (await import('../../src/core/db/tenantModels.js')).legacyModels;
  m.policyAccess = await import('../../src/modules/tenant/policies/policyAccess.js');
  m.customerAccess = await import('../../src/modules/tenant/customers/customerAccess.js');
  m.jwtLib = await import('../../src/core/auth/jwt.js');
  m.env = (await import('../../src/config/env.js')).env;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  const { createApp } = await import('../../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

  A = await agency('Agency Alpha Insurance');
  B = await agency('Agency Beta Brokers');
  cA1 = (await customerIn(A.tenant._id, { name: 'Priya Shah', email: priya }, A.ownerId))._id;
  cA2 = (await customerIn(A.tenant._id, { name: 'Ravi Mehta', email: ravi }, A.ownerId))._id;
  cB1 = (await customerIn(B.tenant._id, { name: 'Priya S.', email: priya }, B.ownerId))._id;
  cMasked = (await customerIn(A.tenant._id, { name: 'Masked Person', email: 'p****@example.com' }, A.ownerId))._id;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

// ---------- invitation & activation ----------

test('staff invites an existing customer: email in the chosen language with a link and a code; status visible', async () => {
  const inv = await invite(A.staffToken, cA1, { language: 'gu' });
  assert.equal(inv.status, 201, JSON.stringify(inv.json));
  assert.equal(inv.json.data.destinationHint, 'p***@e***.com');
  assert.equal(inv.json.data.language, 'gu');
  assert.equal(inv.json.data.token, undefined, 'the token is never returned to staff');
  const mail = lastMail(priya, 'customer_invitation');
  assert.match(mail.subject, /Agency Alpha Insurance/);
  assert.match(mail.subject, /આમંત્રિત/, 'Gujarati invitation');
  assert.match(mail.text, /https:\/\/app\.example\.test\/app-invite\//, 'link uses the configured CUSTOMER_APP_LINK_BASE');
  const status = await call('GET', `/v1/app/customers/${cA1}/app-access`, { token: A.staffToken, staff: true });
  assert.equal(status.status, 200);
  assert.equal(status.json.data.link, null);
  assert.equal(status.json.data.invitations[0].status, 'PENDING');
});

test('a customer with a masked email cannot be invited; an agent without access gets 404', async () => {
  const masked = await invite(A.staffToken, cMasked);
  assert.equal(masked.status, 422);
  assert.equal(masked.json.code, 'CUSTOMER_EMAIL_REQUIRED');
  // An agent of agency A who has no policies of cA1 cannot see (or invite) that customer.
  const agentUser = await m.User.create({ name: 'Agent Zero', email: 'agent0@agency.test', password: 'password123' });
  await m.Membership.create({ userId: agentUser._id, tenantId: A.tenant._id, role: 'agent', status: 'active', joinedAt: new Date() });
  const login = await call('POST', '/v1/auth/login', { body: { email: 'agent0@agency.test', password: 'password123' } });
  const agentToken = login.json.data.tokens.accessToken;
  const r = await invite(agentToken, cA1);
  assert.equal(r.status, 404);
});

test('preview by link token and by typed code; OTP rules (no code yet, resend cooldown, wrong code)', async () => {
  const { token, code } = invitationFrom(priya);
  const byToken = await call('POST', '/v1/customer/auth/invitations/preview', { body: { token } });
  assert.equal(byToken.status, 200);
  assert.equal(byToken.json.data.agencyName, 'Agency Alpha Insurance');
  assert.equal(byToken.json.data.accountExists, false);
  const byCode = await call('POST', '/v1/customer/auth/invitations/preview', { body: { code: code.toLowerCase().replace(/-/g, ' ') } });
  assert.equal(byCode.status, 200, 'codes are accepted in lower case with spaces');

  const early = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp: '123456', password: PASSWORD, name: 'Priya Shah' } });
  assert.equal(early.json.code, 'OTP_EXPIRED');

  assert.equal((await call('POST', '/v1/customer/auth/invitations/otp', { body: { token } })).status, 200);
  const again = await call('POST', '/v1/customer/auth/invitations/otp', { body: { token } });
  assert.equal(again.status, 429);
  assert.equal(again.json.code, 'OTP_RESEND_TOO_SOON');

  const wrong = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp: otpFrom(priya) === '000000' ? '111111' : '000000', password: PASSWORD, name: 'Priya Shah' } });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.code, 'OTP_INVALID');
  assert.equal(wrong.json.errors.attemptsLeft, 4);
});

test('weak passwords and unknown body fields are refused before the OTP is used', async () => {
  const { token } = invitationFrom(priya);
  const weak = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp: otpFrom(priya), password: 'short', name: 'Priya Shah' } });
  assert.equal(weak.status, 400);
  const extra = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp: otpFrom(priya), password: PASSWORD, name: 'Priya Shah', tenantId: B.tenant._id.toString() } });
  assert.equal(extra.status, 400, 'strict schema: a tenantId in the body is refused');
});

test('accept: account + link created, signed in to agency A; no duplicate customer record; invitation is single-use', async () => {
  const { token } = invitationFrom(priya);
  const customersBefore = await m.ctx.runWithContext({ tenantId: A.tenant._id, models: m.legacyModels(), permissions: [] }, async () => await m.legacyModels().Customer.countDocuments({}));
  const r = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp: otpFrom(priya), password: PASSWORD, name: 'Priya Shah', language: 'gu', device } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  priyaSignIn = r.json.data;
  assert.equal(priyaSignIn.account.email, priya);
  assert.equal(priyaSignIn.account.emailVerified, true);
  assert.equal(priyaSignIn.account.preferredLanguage, 'gu');
  assert.equal(priyaSignIn.links.length, 1);
  assert.equal(priyaSignIn.links[0].availability, 'available');
  assert.ok(priyaSignIn.activeLinkId);
  assert.ok(priyaSignIn.tokens.refreshToken && priyaSignIn.tokens.accessToken);
  assert.equal(priyaSignIn.tokens.accessExpiresIn, 900);
  const customersAfter = await m.ctx.runWithContext({ tenantId: A.tenant._id, models: m.legacyModels(), permissions: [] }, async () => await m.legacyModels().Customer.countDocuments({}));
  assert.equal(customersAfter, customersBefore, 'the agency customer record is linked, never duplicated');
  const link = await m.CustomerLink.findOne({ accountId: priyaSignIn.account.id }).lean();
  assert.equal(link!.customerId.toString(), cA1.toString());

  const reuse = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp: '123456', password: PASSWORD, name: 'Priya Shah' } });
  assert.equal(reuse.status, 410);
  assert.equal(reuse.json.code, 'INVITATION_INVALID');
  const reinvite = await invite(A.staffToken, cA1);
  assert.equal(reinvite.status, 409);
  assert.equal(reinvite.json.code, 'ALREADY_LINKED');
});

test('profile: the agency record of THIS customer only, from the token-bound agency', async () => {
  const r = await call('GET', '/v1/customer/profile', { token: priyaSignIn.tokens.accessToken });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.data.name, 'Priya Shah');
  assert.equal(r.json.data.agency.name, 'Agency Alpha Insurance');
  assert.equal(r.json.data.phone, '98xxxxxx10', 'mobile shown masked');
  // An X-Tenant-Id header (or query) cannot move the request to another agency.
  const steer = await call('GET', `/v1/customer/profile?tenantId=${B.tenant._id}`, { token: priyaSignIn.tokens.accessToken, headers: { 'X-Tenant-Id': B.tenant._id.toString() } });
  assert.equal(steer.json.data.agency.name, 'Agency Alpha Insurance');
});

// ---------- token scope isolation ----------

test('customer tokens are refused by staff, platform and portal routes', async () => {
  const t = priyaSignIn.tokens.accessToken;
  for (const [method, path] of [
    ['GET', '/v1/app/customers'],
    ['GET', '/v1/app/policies'],
    ['GET', '/v1/auth/me'],
    ['GET', '/v1/auth/sessions'],
    ['GET', '/v1/platform/tenants'],
    ['GET', '/v1/platform/auth/me'],
    ['GET', '/v1/portal/me'],
  ] as const) {
    const r = await call(method, path, { token: t, headers: { 'X-Tenant-Id': A.tenant._id.toString() } });
    assert.ok(r.status === 401 || r.status === 403, `${path} answered ${r.status}`);
  }
  assert.throws(() => m.jwtLib.verifyAccessToken(t));
  assert.throws(() => m.jwtLib.verifySelectionToken(t));
  assert.throws(() => m.jwtLib.verifyPortalToken(t));
});

test('staff tokens are refused by customer routes', async () => {
  const profile = await call('GET', '/v1/customer/profile', { token: A.staffToken });
  assert.equal(profile.status, 403);
  assert.equal(profile.json.code, 'WRONG_TOKEN_SCOPE');
  const me = await call('GET', '/v1/customer/me', { token: A.staffToken });
  assert.equal(me.status, 403);
});

test('staff helpers fail closed inside a customer context', () => {
  const ctx = { tenantId: A.tenant._id, models: m.legacyModels(), permissions: [], customer: { accountId: new Types.ObjectId(), customerId: cA1, linkId: new Types.ObjectId() } };
  m.ctx.runWithContext(ctx, () => {
    assert.throws(() => m.policyAccess.scopeAgentIds(), /customer app request/);
    assert.throws(() => m.policyAccess.policyScope(), /customer app request/);
    assert.throws(() => m.policyAccess.currentAgentId(), /customer app request/);
    assert.throws(() => m.customerAccess.familyScope(), /customer app request/);
  });
});

// ---------- sessions ----------

test('login with email (and wrong password answered like an unknown account); account-level vs link-bound', async () => {
  const wrong = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: 'Wrong#2026x', device } });
  const unknown = await call('POST', '/v1/customer/auth/login', { body: { identifier: 'nobody@example.com', password: 'Wrong#2026x', device } });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.json.code, unknown.json.code);
  assert.equal(wrong.json.message, unknown.json.message);
  const ok = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya.toUpperCase(), password: PASSWORD, device } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.data.activeLinkId, priyaSignIn.activeLinkId, 'last used agency is entered');
  const extra = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, tenantId: A.tenant._id.toString() } });
  assert.equal(extra.status, 400);
});

test('refresh rotates; a lost response can be retried within the grace window; replay after it ends the session', async () => {
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const first = login.json.data.tokens.refreshToken;
  const r1 = await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: first, linkId: login.json.data.activeLinkId } });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.json.data.tokens.refreshToken, first);
  assert.equal(r1.json.data.activeLinkId, login.json.data.activeLinkId);
  // The app never received r1 (network drop) and retries with `first` inside the grace window.
  const retry = await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: first } });
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
  const latest = retry.json.data.tokens.refreshToken;
  assert.ok(latest && latest !== r1.json.data.tokens.refreshToken);
  assert.equal(retry.json.data.activeLinkId, null, 'no linkId requested: account-level token');
  // After the grace window, presenting the old token again is treated as theft: the session ends.
  await wait(GRACE_MS + 100);
  const replay = await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: first } });
  assert.equal(replay.status, 401);
  assert.equal(replay.json.code, 'REFRESH_REUSED');
  const afterTheft = await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: latest } });
  assert.equal(afterTheft.status, 401, 'the whole session was revoked');
});

test('account-level tokens cannot read agency data (LINK_REQUIRED)', async () => {
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const r = await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: login.json.data.tokens.refreshToken } });
  const accountLevel = r.json.data.tokens.accessToken;
  const profile = await call('GET', '/v1/customer/profile', { token: accountLevel });
  assert.equal(profile.status, 403);
  assert.equal(profile.json.code, 'LINK_REQUIRED');
  assert.equal((await call('GET', '/v1/customer/me', { token: accountLevel })).status, 200);
});

// ---------- several agencies ----------

let priyaLinkA = '';
let priyaLinkB = '';
test('the same person invited by a second agency links it to the EXISTING account (sign in + OTP)', async () => {
  const inv = await invite(B.staffToken, cB1, { language: 'hi' });
  assert.equal(inv.status, 201);
  assert.match(lastMail(priya, 'customer_invitation').subject, /आमंत्रित/);
  const { token } = invitationFrom(priya);
  const preview = await call('POST', '/v1/customer/auth/invitations/preview', { body: { token } });
  assert.equal(preview.json.data.accountExists, true);
  await call('POST', '/v1/customer/auth/invitations/otp', { body: { token } });
  const newAccount = await call('POST', '/v1/customer/auth/invitations/accept', { body: { token, otp: otpFrom(priya), password: PASSWORD, name: 'Priya Shah' } });
  assert.equal(newAccount.status, 409);
  assert.equal(newAccount.json.code, 'ACCOUNT_EXISTS_SIGN_IN');
  assert.equal(await m.CustomerAccount.countDocuments({ email: priya }), 1, 'never a second account');

  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const linked = await call('POST', '/v1/customer/auth/invitations/link', { token: login.json.data.tokens.accessToken, body: { token, otp: otpFrom(priya) } });
  assert.equal(linked.status, 200, JSON.stringify(linked.json));
  assert.equal(linked.json.data.links.length, 2);
  priyaLinkA = linked.json.data.links.find((l: any) => l.agencyName === 'Agency Alpha Insurance').id;
  priyaLinkB = linked.json.data.links.find((l: any) => l.agencyName === 'Agency Beta Brokers').id;
});

test('another account cannot use an invitation sent to someone else (destination mismatch)', async () => {
  const raviSignIn = await activate(A.staffToken, cA2, ravi, 'Ravi Mehta');
  const fresh = await customerIn(B.tenant._id, { name: 'Priya again', email: 'priya.other@example.com' }, B.ownerId);
  await invite(B.staffToken, fresh._id);
  const { token } = invitationFrom('priya.other@example.com');
  await call('POST', '/v1/customer/auth/invitations/otp', { body: { token } });
  const r = await call('POST', '/v1/customer/auth/invitations/link', { token: raviSignIn.tokens.accessToken, body: { token, otp: otpFrom('priya.other@example.com') } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'INVITATION_DESTINATION_MISMATCH');
});

test('switching agencies: each token reads only its own agency; another account’s link is not usable', async () => {
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const t = login.json.data.tokens.accessToken;
  const toB = await call('POST', '/v1/customer/auth/switch', { token: t, body: { linkId: priyaLinkB } });
  assert.equal(toB.status, 200);
  const profB = await call('GET', '/v1/customer/profile', { token: toB.json.data.accessToken });
  assert.equal(profB.json.data.agency.name, 'Agency Beta Brokers');
  assert.equal(profB.json.data.name, 'Priya S.');
  const toA = await call('POST', '/v1/customer/auth/switch', { token: t, body: { linkId: priyaLinkA } });
  const profA = await call('GET', '/v1/customer/profile', { token: toA.json.data.accessToken });
  assert.equal(profA.json.data.agency.name, 'Agency Alpha Insurance');

  const raviLogin = await call('POST', '/v1/customer/auth/login', { body: { identifier: ravi, password: PASSWORD, device } });
  const steal = await call('POST', '/v1/customer/auth/switch', { token: raviLogin.json.data.tokens.accessToken, body: { linkId: priyaLinkB } });
  assert.equal(steal.status, 404);
  assert.equal(steal.json.code, 'LINK_NOT_FOUND');
});

test('forged tokens: wrong secret, or a link combined with another agency / customer, are refused', async () => {
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const good = jwt.decode(login.json.data.tokens.accessToken) as Record<string, any>;
  const sign = (p: Record<string, unknown>, secret = m.env.JWT_SECRET) => jwt.sign({ ...p }, secret, { algorithm: 'HS256', expiresIn: '5m' });
  const base = { scope: 'customer', sub: good.sub, sid: good.sid, sv: good.sv };
  const wrongSecret = await call('GET', '/v1/customer/profile', { token: sign({ ...base, lid: priyaLinkA, tid: A.tenant._id.toString(), cid: cA1.toString() }, 'x'.repeat(40)) });
  assert.equal(wrongSecret.status, 401);
  const crossTenant = await call('GET', '/v1/customer/profile', { token: sign({ ...base, lid: priyaLinkA, tid: B.tenant._id.toString(), cid: cB1.toString() }) });
  assert.equal(crossTenant.status, 404);
  assert.equal(crossTenant.json.code, 'LINK_NOT_FOUND');
  const otherCustomer = await call('GET', '/v1/customer/profile', { token: sign({ ...base, lid: priyaLinkA, tid: A.tenant._id.toString(), cid: cA2.toString() }) });
  assert.equal(otherCustomer.status, 404);
  const partial = await call('GET', '/v1/customer/profile', { token: sign({ ...base, lid: priyaLinkA }) });
  assert.equal(partial.status, 401, 'a token with only some link claims is malformed');
});

test('one suspended agency blocks only its own link; the other agency keeps working', async () => {
  await m.Tenant.updateOne({ _id: B.tenant._id }, { $set: { 'lifecycle.state': 'SUSPENDED' } });
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  assert.equal(login.status, 200, 'sign-in never fails because of one agency');
  const me = await call('GET', '/v1/customer/me', { token: login.json.data.tokens.accessToken });
  const states = Object.fromEntries(me.json.data.links.map((l: any) => [l.agencyName, l.availability]));
  assert.deepEqual(states, { 'Agency Alpha Insurance': 'available', 'Agency Beta Brokers': 'suspended' });
  const toB = await call('POST', '/v1/customer/auth/switch', { token: login.json.data.tokens.accessToken, body: { linkId: priyaLinkB } });
  assert.equal(toB.status, 403);
  assert.equal(toB.json.code, 'AGENCY_UNAVAILABLE');
  assert.equal(toB.json.errors.reason, 'SUSPENDED');
  const toA = await call('POST', '/v1/customer/auth/switch', { token: login.json.data.tokens.accessToken, body: { linkId: priyaLinkA } });
  assert.equal((await call('GET', '/v1/customer/profile', { token: toA.json.data.accessToken })).status, 200);
  // A refresh asking for the suspended agency still succeeds, with an account-level token.
  const r = await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: login.json.data.tokens.refreshToken, linkId: priyaLinkB } });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.activeLinkId, null);
  // Expired trial: same per-link behaviour.
  await m.Tenant.updateOne({ _id: B.tenant._id }, { $set: { 'lifecycle.state': 'ACTIVE_TRIAL', 'lifecycle.trialEndsAt': new Date(Date.now() - 86_400_000) } });
  const toB2 = await call('POST', '/v1/customer/auth/switch', { token: login.json.data.tokens.accessToken, body: { linkId: priyaLinkB } });
  assert.equal(toB2.json.errors.reason, 'EXPIRED');
  await m.Tenant.updateOne({ _id: B.tenant._id }, { $set: { 'lifecycle.state': 'ACTIVE_TRIAL', 'lifecycle.trialEndsAt': new Date(Date.now() + 7 * 86_400_000) } });
});

test('a link-bound token stops working the moment the agency becomes unavailable', async () => {
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const toB = await call('POST', '/v1/customer/auth/switch', { token: login.json.data.tokens.accessToken, body: { linkId: priyaLinkB } });
  assert.equal((await call('GET', '/v1/customer/profile', { token: toB.json.data.accessToken })).status, 200);
  await m.Tenant.updateOne({ _id: B.tenant._id }, { $set: { 'lifecycle.state': 'SUSPENDED' } });
  const r = await call('GET', '/v1/customer/profile', { token: toB.json.data.accessToken });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'AGENCY_UNAVAILABLE');
  await m.Tenant.updateOne({ _id: B.tenant._id }, { $set: { 'lifecycle.state': 'ACTIVE_TRIAL' } });
});

// ---------- devices, password ----------

test('devices: list, revoke another device, logout, logout everywhere', async () => {
  const d1 = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device: { ...device, deviceName: 'Phone One' } } });
  const d2 = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device: { platform: 'ios', appVersion: '1.0.0', deviceName: 'Phone Two' } } });
  const list = await call('GET', '/v1/customer/auth/sessions', { token: d1.json.data.tokens.accessToken });
  assert.equal(list.status, 200);
  const two = list.json.data.find((s: any) => s.device?.includes('Phone Two'));
  assert.ok(two && !two.current);
  assert.ok(list.json.data.find((s: any) => s.current));
  assert.equal((await call('DELETE', `/v1/customer/auth/sessions/${two.id}`, { token: d1.json.data.tokens.accessToken })).status, 200);
  assert.equal((await call('GET', '/v1/customer/me', { token: d2.json.data.tokens.accessToken })).json.code, 'SESSION_REVOKED');
  // Staff session ids are never reachable from the customer API.
  const staffSessions = await call('GET', '/v1/auth/sessions', { token: A.staffToken, staff: true });
  const staffSid = staffSessions.json.data[0].id;
  assert.equal((await call('DELETE', `/v1/customer/auth/sessions/${staffSid}`, { token: d1.json.data.tokens.accessToken })).status, 404);

  assert.equal((await call('POST', '/v1/customer/auth/logout', { token: d1.json.data.tokens.accessToken })).status, 200);
  assert.equal((await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: d1.json.data.tokens.refreshToken } })).status, 401);

  const d3 = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const d4 = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  assert.equal((await call('POST', '/v1/customer/auth/logout-all', { token: d3.json.data.tokens.accessToken })).status, 200);
  for (const d of [d3, d4]) {
    assert.equal((await call('GET', '/v1/customer/me', { token: d.json.data.tokens.accessToken })).status, 401);
    assert.equal((await call('POST', '/v1/customer/auth/refresh', { body: { refreshToken: d.json.data.tokens.refreshToken } })).status, 401);
  }
});

test('forgot password: emailed code -> reset token -> new password; every session ends', async () => {
  const before = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const unknown = await call('POST', '/v1/customer/auth/password/forgot', { body: { identifier: 'nobody@example.com' } });
  const known = await call('POST', '/v1/customer/auth/password/forgot', { body: { identifier: priya } });
  assert.equal(unknown.status, 200);
  assert.equal(known.status, 200);
  assert.equal(unknown.json.message, known.json.message, 'no account enumeration');
  const bad = await call('POST', '/v1/customer/auth/password/verify', { body: { identifier: priya, otp: '000000' } });
  assert.equal(bad.json.code, 'OTP_INVALID');
  const ok = await call('POST', '/v1/customer/auth/password/verify', { body: { identifier: priya, otp: otpFrom(priya, 'customer_password_reset_otp') } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const NEW = 'Brand#New2026';
  assert.equal((await call('POST', '/v1/customer/auth/password/reset', { body: { resetToken: ok.json.data.resetToken, newPassword: NEW } })).status, 200);
  assert.equal((await call('POST', '/v1/customer/auth/password/reset', { body: { resetToken: ok.json.data.resetToken, newPassword: NEW } })).json.code, 'RESET_TOKEN_INVALID', 'single use');
  assert.equal((await call('GET', '/v1/customer/me', { token: before.json.data.tokens.accessToken })).status, 401);
  assert.equal((await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD } })).status, 401);
  const relogin = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: NEW } });
  assert.equal(relogin.status, 200);
  // change-password puts the original back (other devices signed out, this one keeps working)
  const changed = await call('POST', '/v1/customer/auth/change-password', { token: relogin.json.data.tokens.accessToken, body: { currentPassword: NEW, newPassword: PASSWORD } });
  assert.equal(changed.status, 200);
  assert.equal((await call('GET', '/v1/customer/profile', { token: changed.json.data.tokens.accessToken })).status, 200, 'still bound to its agency');
});

test('5 wrong passwords lock sign-in for 15 minutes (also with the right password)', async () => {
  for (let i = 0; i < 5; i++) await call('POST', '/v1/customer/auth/login', { body: { identifier: ravi, password: 'Nope#20261' } });
  const locked = await call('POST', '/v1/customer/auth/login', { body: { identifier: ravi, password: PASSWORD } });
  assert.equal(locked.status, 423);
  assert.equal(locked.json.code, 'ACCOUNT_LOCKED');
  assert.ok(locked.json.errors.retryAfterSec > 800);
  await m.CustomerAccount.updateOne({ email: ravi }, { $set: { lockedUntil: null } });
});

// ---------- staff-side changes to the agency's records ----------

test('merging two customer records that both use the app is refused', async () => {
  const r = await call('POST', `/v1/app/customers/${cA2}/merge`, { token: A.staffToken, staff: true, body: { intoId: cA1.toString() } });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'BOTH_HAVE_APP_ACCESS');
});

test('merging a linked record into an unlinked one moves the link (same account)', async () => {
  const dup = await customerIn(A.tenant._id, { name: 'Ravi M.', email: 'ravi.dup@example.com' }, A.ownerId);
  const raviAccount = await m.CustomerAccount.findOne({ email: ravi }).lean();
  const r = await call('POST', `/v1/app/customers/${cA2}/merge`, { token: A.staffToken, staff: true, body: { intoId: dup._id.toString() } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const links = await m.CustomerLink.find({ accountId: raviAccount!._id, tenantId: A.tenant._id }).lean();
  assert.equal(links.filter((l) => l.status === 'active').length, 1);
  assert.equal(links.find((l) => l.status === 'active')!.customerId.toString(), dup._id.toString());
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: ravi, password: PASSWORD } });
  const prof = await call('GET', '/v1/customer/profile', { token: login.json.data.tokens.accessToken });
  assert.equal(prof.json.data.name, 'Ravi M.');
  cA2 = dup._id;
});

test('staff revoke app access: that agency stops at once, the other agency keeps working', async () => {
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: priya, password: PASSWORD, device } });
  const toA = await call('POST', '/v1/customer/auth/switch', { token: login.json.data.tokens.accessToken, body: { linkId: priyaLinkA } });
  const toB = await call('POST', '/v1/customer/auth/switch', { token: login.json.data.tokens.accessToken, body: { linkId: priyaLinkB } });
  const revoke = await call('POST', `/v1/app/customers/${cA1}/app-access/revoke`, { token: A.staffToken, staff: true, body: {} });
  assert.equal(revoke.status, 200);
  const r = await call('GET', '/v1/customer/profile', { token: toA.json.data.accessToken });
  assert.equal(r.status, 404);
  assert.equal(r.json.code, 'LINK_NOT_FOUND');
  assert.equal((await call('GET', '/v1/customer/profile', { token: toB.json.data.accessToken })).status, 200);
  const status = await call('GET', `/v1/app/customers/${cA1}/app-access`, { token: A.staffToken, staff: true });
  assert.equal(status.json.data.link, null);
  assert.equal(status.json.data.canInvite, true);
});

test('deleting the agency customer record revokes its link', async () => {
  const login = await call('POST', '/v1/customer/auth/login', { body: { identifier: ravi, password: PASSWORD } });
  const t = login.json.data.tokens.accessToken;
  assert.equal((await call('GET', '/v1/customer/profile', { token: t })).status, 200);
  const del = await call('DELETE', `/v1/app/customers/${cA2}`, { token: A.staffToken, staff: true });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal((await call('GET', '/v1/customer/profile', { token: t })).json.code, 'LINK_NOT_FOUND');
  const me = await call('GET', '/v1/customer/me', { token: t });
  assert.equal(me.status, 200, 'the account itself stays');
  assert.equal(me.json.data.links.length, 0);
});

// ---------- existing auth keeps working ----------

test('existing staff login, staff sessions and the PIN customer portal keep working', async () => {
  const login = await call('POST', '/v1/auth/login', { body: { email: A.ownerEmail, password: 'password123' } });
  assert.equal(login.status, 200);
  assert.equal(login.json.data.next, 'app');
  const custs = await call('GET', '/v1/app/customers', { token: login.json.data.tokens.accessToken, staff: true });
  assert.equal(custs.status, 200);
  const link = await call('POST', `/v1/app/customers/${cA1}/portal-links`, { token: login.json.data.tokens.accessToken, staff: true, body: { pin: '4321' } });
  assert.equal(link.status, 201, JSON.stringify(link.json));
  const portalToken = String(link.json.data.url).split('/portal/')[1];
  const session = await call('POST', '/v1/portal/session', { body: { token: portalToken, pin: '4321' } });
  assert.equal(session.status, 200);
  const view = await call('GET', '/v1/portal/me', { token: session.json.data.sessionToken });
  assert.equal(view.status, 200);
  // A portal session token is not a customer app token either.
  assert.equal((await call('GET', '/v1/customer/me', { token: session.json.data.sessionToken })).status, 403);
});
