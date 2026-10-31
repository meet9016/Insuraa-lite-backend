/**
 * Tests for the platform database connection (src/config/database.ts).
 *
 * Uses its own in-memory MongoDB replica set and NODE_ENV=test, so config/env.ts never loads
 * .env and nothing here can reach a real database or Atlas. Covers: connecting through
 * PLATFORM_MONGODB_URI, platform models (users with password hashing, plans, a transaction)
 * still working on the default connection, and failures that exit without printing the
 * password or the connection string.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DB = 'insuraa_platform_unit_test';
let rs: MongoMemoryReplSet;
let database: typeof import('../../src/config/database.js');

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.NODE_ENV = 'test';
  process.env.APP_ENV = 'test';
  process.env.PLATFORM_MONGODB_URI = rs.getUri(DB);
  delete process.env.MONGODB_URI;
  database = await import('../../src/config/database.js');
  await database.connectDatabase();
});

after(async () => {
  await database.disconnectDatabase();
  await rs.stop({ doCleanup: true, force: true });
});

test('connects to the database named in PLATFORM_MONGODB_URI', async () => {
  const { env } = await import('../../src/config/env.js');
  assert.equal(mongoose.connection.readyState, 1);
  assert.equal(mongoose.connection.name, DB);
  assert.equal(env.PLATFORM_DB_NAME, DB);
  assert.equal(env.APP_ENV, 'test');
});

test('platform models still work on the default connection', async () => {
  const { User } = await import('../../src/modules/platform/users/user.model.js');
  const { Plan } = await import('../../src/modules/platform/plans/plan.model.js');
  const { withTransaction } = await import('../../src/core/db/transaction.js');

  const created = await User.create({ name: 'Platform Check', email: 'platform.check@example.com', password: 'correct-horse-1' });
  const loaded = await User.findById(created._id).select('+password');
  assert.ok(loaded);
  assert.notEqual(loaded.password, 'correct-horse-1', 'password must be stored hashed');
  assert.equal(await loaded.comparePassword('correct-horse-1'), true);
  assert.equal(await loaded.comparePassword('wrong-password'), false);

  await withTransaction(async (session) => {
    await Plan.create([{ code: 'unit-basic', name: 'Unit Basic', priceInPaise: 49900, interval: 'month' }], { session });
  });
  assert.equal(await Plan.countDocuments({ code: 'unit-basic' }), 1);
  assert.equal(User.db.name, DB);
  assert.equal(Plan.db.name, DB);
});

/** Runs connectOnce.ts in a child process with the given environment. */
const runConnect = (extraEnv: Record<string, string>) =>
  new Promise<{ code: number | null; output: string }>((resolve) => {
    const childEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', APP_ENV: 'test', ...extraEnv };
    const child = spawn('npx', ['tsx', 'tests/unit/fixtures/connectOnce.ts'], { cwd: backend, env: childEnv, shell: true });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('exit', (code) => resolve({ code, output }));
  });

test('a failed connection exits with code 1 and never prints the password or URI', async () => {
  const password = 'NeverPrintThisPw42';
  const uri = `mongodb://leakcheck:${password}@127.0.0.1:1/${DB}?serverSelectionTimeoutMS=2000&connectTimeoutMS=2000`;
  const { code, output } = await runConnect({ PLATFORM_MONGODB_URI: uri });
  assert.equal(code, 1, output);
  assert.match(output, /Failed to connect to the platform database/);
  assert.ok(!output.includes(password), 'output leaked the password');
  assert.ok(!output.includes('leakcheck:'), 'output leaked the credentials');
});

test('invalid configuration exits before connecting and prints names only', async () => {
  const password = 'AnotherHiddenPw77';
  const { code, output } = await runConnect({ PLATFORM_MONGODB_URI: `mongodb://user:${password}@127.0.0.1:1/insuraa_platform` });
  assert.equal(code, 1, output);
  assert.match(output, /PLATFORM_MONGODB_URI: database name must end with _test/);
  assert.ok(!output.includes(password), 'output leaked the password');
});
