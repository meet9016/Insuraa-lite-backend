/**
 * Audit fix #3: refreshing a session for a blocked company must not cost the person their other
 * companies. The access check runs BEFORE the refresh token is rotated, so a refusal leaves the
 * device's refresh token as it was (no false "token reuse" sign-out), while real reuse of an old
 * token is still detected. In-process, in-memory database, shared-database clients
 * (PROVISIONING_MODE=off).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';

let rs: MongoMemoryReplSet;
const m = {} as {
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js');
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Session: typeof import('../../src/modules/platform/sessions/session.model.js').Session;
  SessionService: typeof import('../../src/modules/platform/sessions/session.service.js');
  AuthService: typeof import('../../src/modules/auth/auth.service.js');
  runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;
};
const DAY = 24 * 60 * 60 * 1000;
const GRACE_MS = 300;
let seq = 0;

const company = async (email = `ref${++seq}@example.com`) =>
  (await m.runAsPlatform(() => m.TenantService.createTenantWithOwner({ tenantName: `Ref Co ${++seq}`, owner: { name: 'Ref Owner', email, password: 'password123' }, enforceSingleTrial: false }))).tenant;
const expire = (id: Types.ObjectId) => m.Tenant.updateOne({ _id: id }, { $set: { 'lifecycle.trialEndsAt': new Date(Date.now() - DAY) } });
const join = async (userId: Types.ObjectId, tenantId: Types.ObjectId) => m.Membership.create({ userId, tenantId, role: 'staff', status: 'active', joinedAt: new Date() });
const hashOf = async (sessionId: Types.ObjectId) => (await m.Session.findById(sessionId).lean())!.tokenHash;
const revoked = async (sessionId: Types.ObjectId) => (await m.Session.findById(sessionId).lean())!.revokedAt !== null;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_refresh_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    SESSION_ROTATION_GRACE_MS: String(GRACE_MS),
  });
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Session = (await import('../../src/modules/platform/sessions/session.model.js')).Session;
  m.SessionService = await import('../../src/modules/platform/sessions/session.service.js');
  m.AuthService = await import('../../src/modules/auth/auth.service.js');
  m.runAsPlatform = (await import('../../src/core/context/requestContext.js')).runAsPlatform;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

/** A person in an expired company AND an active one, signed in on two devices. */
const twoCompanyPerson = async () => {
  const expired = await company();
  const active = await company();
  const user = await m.User.create({ name: 'Two Cos', email: `two${++seq}@example.com`, password: 'password123' });
  await join(user._id, expired._id);
  await join(user._id, active._id);
  await expire(expired._id);
  const deviceA = await m.SessionService.create(user._id, 'tenant', {});
  const deviceB = await m.SessionService.create(user._id, 'tenant', {});
  return { expired, active, user, deviceA, deviceB };
};

test('expired company: refused WITHOUT rotating the token; the same token still works for the active company', async () => {
  const { expired, active, deviceA, deviceB } = await twoCompanyPerson();
  const before = await hashOf(deviceA.session._id);
  await assert.rejects(m.AuthService.refresh(deviceA.refreshToken, 'tenant', expired._id.toString()), (e: { statusCode: number; code: string; rotatedRefreshToken?: string }) => e.statusCode === 402 && e.code === 'TRIAL_EXPIRED' && !e.rotatedRefreshToken);
  assert.equal(await hashOf(deviceA.session._id), before, 'refresh token not rotated');
  assert.equal(await revoked(deviceA.session._id), false);

  // Long after the grace window, the SAME (never rotated) token refreshes the active company.
  await wait(GRACE_MS + 200);
  const ok = await m.AuthService.refresh(deviceA.refreshToken, 'tenant', active._id.toString());
  assert.equal((ok.result as { next: string; tenant: { id: string } }).tenant.id, active._id.toString());
  assert.ok(ok.newRefreshToken, 'rotated now');
  assert.equal(await revoked(deviceA.session._id), false, 'no false reuse detection, no sign-out');
  // The other device was never touched.
  assert.equal(await revoked(deviceB.session._id), false);
  assert.ok(await m.AuthService.refresh(deviceB.refreshToken, 'tenant', active._id.toString()));
});

test('landing without a company (new tab) skips the expired company and enters the active one', async () => {
  const { active, deviceA } = await twoCompanyPerson();
  const res = await m.AuthService.refresh(deviceA.refreshToken, 'tenant');
  const result = res.result as { next: string; tenant?: { id: string } };
  assert.equal(result.next, 'app');
  assert.equal(result.tenant!.id, active._id.toString());
});

test('switching: to the active company works, to the expired one is refused; the session survives', async () => {
  const { expired, active, user, deviceA } = await twoCompanyPerson();
  const sid = deviceA.session._id.toString();
  await assert.rejects(m.AuthService.switchTenant(user, expired._id.toString(), sid), { code: 'TRIAL_EXPIRED' });
  const entered = await m.AuthService.switchTenant(user, active._id.toString(), sid);
  assert.equal(entered.tenant.id, active._id.toString());
  assert.equal(await revoked(deviceA.session._id), false);
});

test('only one company, expired: refused (402), token not rotated, nothing revoked; login refused too', async () => {
  const c = await company('single-expired@example.com');
  await expire(c._id);
  const owner = (await m.User.findOne({ email: 'single-expired@example.com' }))!;
  const device = await m.SessionService.create(owner._id, 'tenant', {});
  const before = await hashOf(device.session._id);
  await assert.rejects(m.AuthService.refresh(device.refreshToken, 'tenant', c._id.toString()), { code: 'TRIAL_EXPIRED' });
  await assert.rejects(m.AuthService.refresh(device.refreshToken, 'tenant'), { code: 'TRIAL_EXPIRED' });
  assert.equal(await hashOf(device.session._id), before);
  assert.equal(await revoked(device.session._id), false);
  await assert.rejects(m.AuthService.login({ email: 'single-expired@example.com', password: 'password123' }, {}), { code: 'TRIAL_EXPIRED' });
});

test('only one company, active: refresh works and rotates as before', async () => {
  const c = await company('single-active@example.com');
  const owner = (await m.User.findOne({ email: 'single-active@example.com' }))!;
  const device = await m.SessionService.create(owner._id, 'tenant', {});
  const res = await m.AuthService.refresh(device.refreshToken, 'tenant', c._id.toString());
  assert.ok(res.newRefreshToken && res.newRefreshToken !== device.refreshToken);
  // The new token works; the login still works.
  assert.ok(await m.AuthService.refresh(res.newRefreshToken!, 'tenant', c._id.toString()));
  assert.ok(await m.AuthService.login({ email: 'single-active@example.com', password: 'password123' }, {}));
});

test('genuine reuse of an old refresh token (theft) is still detected and ends that session', async () => {
  const { active, deviceA, deviceB } = await twoCompanyPerson();
  const first = await m.AuthService.refresh(deviceA.refreshToken, 'tenant', active._id.toString());
  assert.ok(first.newRefreshToken);
  // Within the grace window (two tabs refreshing at once): tolerated.
  assert.ok(await m.AuthService.refresh(deviceA.refreshToken, 'tenant', active._id.toString()));
  // After it, the old token presented again = stolen: refused, session ended.
  await wait(GRACE_MS + 200);
  await assert.rejects(m.AuthService.refresh(deviceA.refreshToken, 'tenant', active._id.toString()), { code: 'REFRESH_REUSED' });
  assert.equal(await revoked(deviceA.session._id), true);
  await assert.rejects(m.AuthService.refresh(first.newRefreshToken!, 'tenant', active._id.toString()), { statusCode: 401 }, 'the thief cannot continue either');
  // Another device of the same person is not affected.
  assert.equal(await revoked(deviceB.session._id), false);
  // A stolen OLD token presented for the expired company is also detected (not hidden by the access check).
  const other = await twoCompanyPerson();
  const rotated = await m.AuthService.refresh(other.deviceA.refreshToken, 'tenant', other.active._id.toString());
  assert.ok(rotated.newRefreshToken);
  await wait(GRACE_MS + 200);
  await assert.rejects(m.AuthService.refresh(other.deviceA.refreshToken, 'tenant', other.expired._id.toString()), { code: 'REFRESH_REUSED' });
});

test('a company blocked in the instant after the check: the rotated token is handed back with the error', async () => {
  const { expired, active, deviceA } = await twoCompanyPerson();
  // Simulate the race: the company is usable at the check, blocked right after the rotation.
  await m.Tenant.updateOne({ _id: expired._id }, { $set: { 'lifecycle.trialEndsAt': new Date(Date.now() + DAY) } });
  // The real SessionService.rotate() runs; the hook is one layer down, on the Mongoose model: its
  // only findOneAndUpdate is rotate()'s compare-and-set. Once that write is done, the company is
  // blocked, before rotate() returns. (ES module exports can't be replaced; model methods can.)
  type Exec = (...args: unknown[]) => Promise<unknown>;
  const model = m.Session as unknown as { findOneAndUpdate: (...args: unknown[]) => { exec: Exec } };
  const original = model.findOneAndUpdate;
  const hashBefore = await hashOf(deviceA.session._id);
  let rotatedInDatabase = false;
  model.findOneAndUpdate = function (this: unknown, ...args: unknown[]) {
    const query = original.apply(this, args);
    const run = query.exec.bind(query);
    query.exec = async (...execArgs: unknown[]) => {
      const out = await run(...execArgs);
      rotatedInDatabase = out !== null;
      await expire(expired._id);
      return out;
    };
    return query;
  };
  let handedBack: string | undefined;
  try {
    await assert.rejects(m.AuthService.refresh(deviceA.refreshToken, 'tenant', expired._id.toString()), (e: { code: string; rotatedRefreshToken?: string }) => {
      handedBack = e.rotatedRefreshToken;
      return e.code === 'TRIAL_EXPIRED' && typeof e.rotatedRefreshToken === 'string';
    });
  } finally {
    model.findOneAndUpdate = original;
  }
  assert.ok(rotatedInDatabase, 'the real rotation ran');
  assert.notEqual(await hashOf(deviceA.session._id), hashBefore, 'the stored token changed');
  assert.equal(await revoked(deviceA.session._id), false);
  // The token handed back with the error is the session's real current token: it still works for the active company.
  const next = await m.AuthService.refresh(handedBack, 'tenant', active._id.toString());
  assert.equal((next.result as { tenant?: { id: string } }).tenant?.id, active._id.toString());
});
