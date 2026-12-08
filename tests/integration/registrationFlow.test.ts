/**
 * Company self-registration through the real HTTP API (the same calls the browser makes):
 * POST /v1/auth/register/start -> /verify-email (link from the email) -> /status -> /complete,
 * then sign in. Registration is EMAIL-ONLY: there is no mobile/SMS verification step, the mobile
 * number is stored as contact only, and no phone-verification endpoint or channel exists.
 * Also covers links opened twice / after completion / invalid / expired, completing twice,
 * duplicates, and the "same answer for every email" rule. PROVISIONING_MODE=off (trial starts at once).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

let rs: MongoMemoryReplSet;
let server: Server;
let base = '';
let seq = 0;
const m = {} as {
  outbox: typeof import('../../src/modules/platform/email/email.service.js').outbox;
  pin: typeof import('../../src/modules/platform/integrations/pincode.service.js');
  Registration: typeof import('../../src/modules/platform/registrations/registration.model.js').Registration;
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (method: string, p: string, body?: unknown): Promise<{ status: number; json: any; headers: Headers }> => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: r.status, json, headers: r.headers };
};
const R = '/v1/auth/register';

const details = (over: Record<string, unknown> = {}) => {
  seq++;
  return {
    fullName: 'Flow Admin',
    email: `flow${seq}@example.com`,
    password: 'Flow-pass-123',
    companyName: `Flow Co ${seq}`,
    phone: `97${String(10_000_000 + seq).slice(-8)}`,
    address: { line1: '1 Station Road', pincode: '400001', city: 'Mumbai', state: 'Maharashtra' },
    ...over,
  };
};
const lastLinkToken = (to: string) => {
  const msg = [...m.outbox.messages].reverse().find((x) => x.to === to && x.template === 'email_verification');
  assert.ok(msg, `a confirmation email was sent to ${to}`);
  return decodeURIComponent(msg.text.match(/token=([^\s&]+)/)![1]);
};

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_regflow_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    REGISTRATION_START_LIMIT_PER_HOUR: '1000',
    RUN_JOBS: 'false',
  });
  m.outbox = (await import('../../src/modules/platform/email/email.service.js')).outbox;
  m.pin = await import('../../src/modules/platform/integrations/pincode.service.js');
  m.Registration = (await import('../../src/modules/platform/registrations/registration.model.js')).Registration;
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  // Never call the internet: a fixed pincode table.
  m.pin.setPincodeLookup(async (pin) => (pin === '400001' ? { pincode: pin, city: 'Mumbai', state: 'Maharashtra', country: 'India', places: [{ name: 'Fort', district: 'Mumbai', state: 'Maharashtra' }] } : 'not_found'));
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  const { createApp } = await import('../../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

test('full journey: register -> email link -> Create my company -> signed in -> sign in again (no mobile verification)', async () => {
  const input = details();

  // Step 1: details; a confirmation link is emailed. Nothing about the phone to verify.
  const start = await call('POST', `${R}/start`, input);
  assert.equal(start.status, 201, JSON.stringify(start.json));
  assert.doesNotMatch(start.json.message, /phone|mobile|sms/i);
  const registrationToken: string = start.json.data.registrationToken;
  assert.ok(registrationToken);
  assert.equal((await call('POST', `${R}/status`, { registrationToken })).json.data.emailVerified, false);

  // Create before the email is verified: refused, and the message asks only for the email.
  const early = await call('POST', `${R}/complete`, { registrationToken });
  assert.equal(early.status, 400);
  assert.equal(early.json.code, 'VERIFICATION_REQUIRED');
  assert.equal(early.json.message, 'Verify your email first.');

  // Step 2: the email link (opened twice, e.g. on two devices: both fine).
  const link = lastLinkToken(input.email);
  for (let i = 0; i < 2; i++) {
    const v = await call('POST', `${R}/verify-email`, { token: link });
    assert.equal(v.status, 200);
    assert.equal(v.json.data.emailVerified, true);
  }
  // The original registration tab polls status and sees it.
  assert.equal((await call('POST', `${R}/status`, { registrationToken })).json.data.emailVerified, true);

  // Step 3: Create my company: company + Admin + signed-in session, mobile never verified.
  const done = await call('POST', `${R}/complete`, { registrationToken });
  assert.equal(done.status, 201, JSON.stringify(done.json));
  assert.equal(done.json.data.next, 'app');
  assert.ok(done.json.data.tokens?.accessToken, 'signed in');
  assert.equal(done.json.data.role, 'owner', 'the registrant is the company owner (Admin)');
  assert.match(done.headers.get('set-cookie') ?? '', /HttpOnly/i, 'refresh cookie for the session');
  const user = await m.User.findOne({ email: input.email }).lean();
  assert.ok(user && user.trialUsed);
  const tenant = await m.Tenant.findOne({ ownerUserId: user._id }).lean();
  assert.ok(tenant);
  assert.equal(tenant.name, input.companyName);
  assert.equal(tenant.contact?.phone, input.phone, 'mobile kept as contact');
  assert.equal(tenant.lifecycle?.state, 'ACTIVE_TRIAL');

  // Completing again (double click / second tab): one company only.
  const again = await call('POST', `${R}/complete`, { registrationToken });
  assert.equal(again.status, 404);
  assert.equal(again.json.code, 'REGISTRATION_NOT_FOUND');
  assert.equal(await m.Tenant.countDocuments({ ownerUserId: user._id }), 1);

  // The email link after the company exists: a clear refusal (the page offers Sign in).
  const late = await call('POST', `${R}/verify-email`, { token: link });
  assert.equal(late.status, 400);
  assert.equal(late.json.code, 'VERIFICATION_LINK_INVALID');

  // Existing user signs in with the password chosen at registration.
  const login = await call('POST', '/v1/auth/login', { email: input.email, password: input.password });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  assert.equal(login.json.data.next, 'app');
});

test('no phone/SMS verification exists in the API', async () => {
  const start = await call('POST', `${R}/start`, details());
  const registrationToken = start.json.data.registrationToken;
  assert.equal((await call('POST', `${R}/verify-phone`, { registrationToken, otp: '123456' })).status, 404, 'no verify-phone endpoint');
  const sms = await call('POST', `${R}/resend`, { registrationToken, channel: 'sms' });
  assert.equal(sms.status, 400, 'no SMS resend channel');
  const email = await call('POST', `${R}/resend`, { registrationToken, channel: 'email' });
  assert.ok([200, 429].includes(email.status), 'email resend exists (cooldown may apply)');
  const status = await call('POST', `${R}/status`, { registrationToken });
  assert.deepEqual(Object.keys(status.json.data).sort(), ['email', 'emailVerified', 'expiresAt', 'phone']);
});

test('invalid and expired links, expired registration', async () => {
  const bad = await call('POST', `${R}/verify-email`, { token: 'x'.repeat(43) });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'VERIFICATION_LINK_INVALID');

  const input = details();
  const { registrationToken } = (await call('POST', `${R}/start`, input)).json.data;
  const link = lastLinkToken(input.email);
  await m.Registration.updateOne({ email: input.email, status: 'PENDING' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const expired = await call('POST', `${R}/verify-email`, { token: link });
  assert.equal(expired.status, 400);
  assert.equal(expired.json.code, 'VERIFICATION_LINK_INVALID');
  const status = await call('POST', `${R}/status`, { registrationToken });
  assert.equal(status.status, 404);
  assert.equal(status.json.code, 'REGISTRATION_NOT_FOUND');
  assert.equal((await call('POST', `${R}/complete`, { registrationToken })).status, 404);
});

test('duplicates: same email after a trial gets the same answer but can never complete; same mobile refused', async () => {
  const first = details();
  const s1 = (await call('POST', `${R}/start`, first)).json.data;
  await call('POST', `${R}/verify-email`, { token: lastLinkToken(first.email) });
  assert.equal((await call('POST', `${R}/complete`, { registrationToken: s1.registrationToken })).status, 201);

  // Same email again: identical response shape (no account discovery), a notice instead of a link.
  const sentBefore = m.outbox.messages.length;
  const s2 = await call('POST', `${R}/start`, details({ email: first.email }));
  assert.equal(s2.status, 201);
  assert.ok(s2.json.data.registrationToken);
  const mail = m.outbox.messages.slice(sentBefore).find((x) => x.to === first.email);
  assert.equal(mail?.template, 'registration_notice');
  const blocked = await call('POST', `${R}/complete`, { registrationToken: s2.json.data.registrationToken });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.json.code, 'VERIFICATION_REQUIRED');

  // Same mobile number with another email: one trial per number.
  const samePhone = await call('POST', `${R}/start`, details({ phone: first.phone }));
  assert.equal(samePhone.status, 409);
  assert.equal(samePhone.json.code, 'PHONE_ALREADY_REGISTERED');
});

test('two "Create my company" clicks at the same moment create one company', async () => {
  const input = details();
  const { registrationToken } = (await call('POST', `${R}/start`, input)).json.data;
  await call('POST', `${R}/verify-email`, { token: lastLinkToken(input.email) });
  const both = await Promise.all([call('POST', `${R}/complete`, { registrationToken }), call('POST', `${R}/complete`, { registrationToken })]);
  assert.equal(both.filter((r) => r.status === 201).length, 1, 'exactly one succeeded');
  const other = both.find((r) => r.status !== 201)!;
  assert.ok([404, 409].includes(other.status), `the other click is refused (got ${other.status})`);
  const user = await m.User.findOne({ email: input.email }).lean();
  assert.equal(await m.Tenant.countDocuments({ ownerUserId: user!._id }), 1);
});
