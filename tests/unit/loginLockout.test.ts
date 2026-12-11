/**
 * Security audit: staff and super admin sign-in (AuthService.verifyCredentials).
 * - LOGIN_LOCK_AFTER wrong passwords in a row lock the account for LOGIN_LOCK_MS, whatever the IP
 *   (the per-IP limiter alone can be spread over many addresses); even the right password is
 *   refused (423 ACCOUNT_LOCKED) while locked, and the lock is audited.
 * - A successful sign-in resets the counter; a password reset ends a lock.
 * - Unknown emails get the same 401 as a wrong password, after the same bcrypt work.
 * - The counter and the lock never appear in the user's JSON.
 * In-process, in-memory database.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

let rs: MongoMemoryReplSet;
const m = {} as {
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  PasswordReset: typeof import('../../src/modules/platform/users/passwordReset.model.js').PasswordReset;
  PasswordResetService: typeof import('../../src/modules/platform/users/passwordReset.service.js');
  AuthService: typeof import('../../src/modules/auth/auth.service.js');
  AuditLog: typeof import('../../src/modules/platform/audit/auditLog.model.js').AuditLog;
};
let seq = 0;

const person = async (extra: Record<string, unknown> = {}) =>
  m.User.create({ name: 'Lock Test', email: `lock${++seq}@example.com`, password: 'right-password-1', ...extra });

/** The error verifyCredentials throws (or null when sign-in succeeds). */
const attempt = (email: string, password: string) =>
  m.AuthService.verifyCredentials(email, password).then(
    () => null,
    (e: { statusCode?: number; code?: string }) => e
  );

const counters = async (id: mongoose.Types.ObjectId) => (await m.User.findById(id).select('+failedLogins +lockedUntil').lean())!;

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_lockout_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
  });
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.PasswordReset = (await import('../../src/modules/platform/users/passwordReset.model.js')).PasswordReset;
  m.PasswordResetService = await import('../../src/modules/platform/users/passwordReset.service.js');
  m.AuthService = await import('../../src/modules/auth/auth.service.js');
  m.AuditLog = (await import('../../src/modules/platform/audit/auditLog.model.js')).AuditLog;
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

test('wrong passwords lock the account, then even the right password is refused (423)', async () => {
  const user = await person();
  for (let i = 1; i < m.AuthService.LOGIN_LOCK_AFTER; i++) {
    const e = await attempt(user.email, 'wrong-password');
    assert.equal(e?.statusCode, 401, `attempt ${i} is a plain invalid login`);
  }
  const last = await attempt(user.email, 'wrong-password');
  assert.equal(last?.statusCode, 401, 'the locking attempt itself still answers like any wrong password');
  const locked = await counters(user._id);
  assert.ok(locked.lockedUntil && locked.lockedUntil.getTime() > Date.now(), 'account is locked');

  const right = await attempt(user.email, 'right-password-1');
  assert.equal(right?.statusCode, 423);
  assert.equal(right?.code, 'ACCOUNT_LOCKED');
  assert.ok(await m.AuditLog.exists({ action: 'auth.login.locked', resourceId: user._id.toString() }), 'the lock is audited');
});

test('the lock ends after LOGIN_LOCK_MS and a successful sign-in resets the counter', async () => {
  const user = await person();
  await m.User.updateOne({ _id: user._id }, { $set: { lockedUntil: new Date(Date.now() - 1000), failedLogins: 3 } });
  assert.equal(await attempt(user.email, 'right-password-1'), null, 'an expired lock no longer blocks');
  const after = await counters(user._id);
  assert.equal(after.failedLogins, 0);
  assert.equal(after.lockedUntil, null);
});

test('parallel wrong guesses are all counted (atomic increment)', async () => {
  const user = await person();
  const n = m.AuthService.LOGIN_LOCK_AFTER - 1;
  await Promise.all(Array.from({ length: n }, () => attempt(user.email, 'wrong-password')));
  assert.equal((await counters(user._id)).failedLogins, n);
});

test('a password reset ends a lock', async () => {
  const user = await person();
  await m.User.updateOne({ _id: user._id }, { $set: { lockedUntil: new Date(Date.now() + 60_000) } });
  const token = crypto.randomBytes(32).toString('base64url');
  await m.PasswordReset.create({ userId: user._id, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 60_000), requestedBy: 'user' });
  await m.PasswordResetService.reset(token, 'brand-new-password-2');
  assert.equal(await attempt(user.email, 'brand-new-password-2'), null);
});

test('unknown email: the same 401 as a wrong password, after comparable bcrypt work', async () => {
  const user = await person();
  await attempt('nobody@example.com', 'x'); // warm-up: builds the dummy hash once
  const t0 = performance.now();
  const unknown = await attempt(`nobody${++seq}@example.com`, 'some-password');
  const tUnknown = performance.now() - t0;
  const t1 = performance.now();
  const wrong = await attempt(user.email, 'some-password');
  const tWrong = performance.now() - t1;
  assert.equal(unknown?.statusCode, 401);
  assert.equal(wrong?.statusCode, 401);
  // bcrypt (cost 10) dominates both; without the dummy compare the unknown case is ~100x faster.
  assert.ok(tUnknown > tWrong / 5, `unknown ${tUnknown.toFixed(1)} ms vs wrong ${tWrong.toFixed(1)} ms`);
});

test('failedLogins and lockedUntil never appear in the user JSON', async () => {
  const user = await person({ failedLogins: 2, lockedUntil: new Date() });
  const json = (await m.User.findById(user._id).select('+failedLogins +lockedUntil'))!.toJSON() as Record<string, unknown>;
  assert.equal('failedLogins' in json, false);
  assert.equal('lockedUntil' in json, false);
});
