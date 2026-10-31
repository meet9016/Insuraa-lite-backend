/**
 * Tests for encrypted credential storage and key rotation
 * (src/modules/platform/credentials/credential.model.ts and credential.service.ts).
 *
 * Uses its own in-memory MongoDB and NODE_ENV=test (config/env.ts does not load .env).
 * Checks that the database never holds plaintext, that the schema refuses extra fields, that
 * documents serialise without the encrypted fields, and that rotation re-encrypts old records.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import type { CredentialCipher as CipherType, CredentialContext } from '../../src/core/crypto/credentialCipher.js';

const K1 = crypto.randomBytes(32).toString('base64');
const K2 = crypto.randomBytes(32).toString('base64');
const SECRET = 'Tenant-Db-Password-Example-123';
const tenantA: CredentialContext = { ownerId: '665f1c2a9b1e8a0012345678', purpose: 'tenant-db-password' };
const tenantB: CredentialContext = { ownerId: '665f1c2a9b1e8a0087654321', purpose: 'tenant-db-password' };

let rs: MongoMemoryReplSet;
let CredentialCipher: typeof CipherType;
let Credential: typeof import('../../src/modules/platform/credentials/credential.model.js').Credential;
let CredentialService: typeof import('../../src/modules/platform/credentials/credential.service.js').CredentialService;
let getCredentialCipher: typeof import('../../src/core/crypto/credentialKeys.js').getCredentialCipher;

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.NODE_ENV = 'test';
  process.env.APP_ENV = 'test';
  process.env.PLATFORM_MONGODB_URI = rs.getUri('insuraa_platform_credentials_test');
  process.env.CREDENTIAL_ENCRYPTION_KEY = K1;
  process.env.CREDENTIAL_ENCRYPTION_KEY_VERSION = '1';
  ({ CredentialCipher } = await import('../../src/core/crypto/credentialCipher.js'));
  ({ Credential } = await import('../../src/modules/platform/credentials/credential.model.js'));
  ({ CredentialService } = await import('../../src/modules/platform/credentials/credential.service.js'));
  ({ getCredentialCipher } = await import('../../src/core/crypto/credentialKeys.js'));
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  await Credential.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

test('the environment key builds the shared cipher', () => {
  const cipher = getCredentialCipher();
  assert.equal(cipher.currentVersion, 1);
  assert.equal(getCredentialCipher(), cipher, 'cipher should be created once');
});

test('store + reveal round trip; the database holds no plaintext', async () => {
  await CredentialService.store(tenantA, SECRET);
  assert.equal(await CredentialService.reveal(tenantA), SECRET);
  assert.equal(await CredentialService.reveal(tenantB), null);

  const raw = await mongoose.connection.db!.collection('credentials').find({}).toArray();
  const dump = JSON.stringify(raw);
  assert.ok(!dump.includes(SECRET), 'plaintext found in the database');
  assert.ok(!dump.includes(Buffer.from(SECRET).toString('base64')), 'base64 plaintext found in the database');
  const allowed = new Set(['__v', '_id', 'ciphertext', 'createdAt', 'iv', 'keyVersion', 'ownerId', 'purpose', 'rotatedAt', 'tag', 'updatedAt']);
  for (const key of Object.keys(raw[0])) assert.ok(allowed.has(key), `unexpected stored field: ${key}`);
});

test('storing again replaces the secret (one record per owner and purpose)', async () => {
  await CredentialService.store(tenantA, 'second-password-value');
  assert.equal(await CredentialService.reveal(tenantA), 'second-password-value');
  assert.equal(await Credential.countDocuments({ ownerId: tenantA.ownerId, purpose: tenantA.purpose }), 1);
});

test('a record copied to another tenant cannot be decrypted (AAD in storage)', async () => {
  const source = await Credential.findOne({ ownerId: tenantA.ownerId }).lean();
  await mongoose.connection.db!.collection('credentials').insertOne({
    ownerId: tenantB.ownerId,
    purpose: tenantB.purpose,
    keyVersion: source!.keyVersion,
    iv: source!.iv,
    tag: source!.tag,
    ciphertext: source!.ciphertext,
  });
  await assert.rejects(CredentialService.reveal(tenantB), { name: 'CredentialCryptoError', code: 'DECRYPT_FAILED' });
  await CredentialService.remove(tenantB);
});

test('the schema refuses plaintext fields and serialises without encrypted fields', async () => {
  await assert.rejects(
    Credential.create({ ownerId: 'x1', purpose: 'tenant-db-password', keyVersion: 1, iv: 'a', tag: 'b', ciphertext: 'c', password: SECRET } as never),
    (err: Error) => /not in schema/i.test(err.message) && !err.message.includes(SECRET)
  );
  const doc = await Credential.findOne({ ownerId: tenantA.ownerId });
  const json = JSON.stringify(doc);
  assert.ok(!json.includes('"ciphertext"') && !json.includes('"iv"') && !json.includes('"tag"'));
  assert.ok(json.includes('"keyVersion"') && json.includes('"ownerId"'));
});

test('key rotation re-encrypts old records and keeps them readable', async () => {
  await Credential.deleteMany({});
  const v1 = new CredentialCipher({ version: 1, keyBase64: K1 });
  const owners = Array.from({ length: 5 }, (_, i) => ({ ownerId: `tenant-${i}`, purpose: 'tenant-db-password' as const }));
  for (const [i, ctx] of owners.entries()) await CredentialService.store(ctx, `secret-${i}`, v1);

  // Step 1-2: new key version 2, old key kept as previous.
  const rotating = new CredentialCipher({ version: 2, keyBase64: K2 }, [{ version: 1, keyBase64: K1 }]);
  assert.equal(await CredentialService.countStale(rotating), 5);
  for (const [i, ctx] of owners.entries()) assert.equal(await CredentialService.reveal(ctx, rotating), `secret-${i}`);

  // A record written during the rotation already uses version 2.
  await CredentialService.store({ ownerId: 'tenant-new', purpose: 'tenant-db-password' }, 'new-secret', rotating);

  // Step 3: rotate.
  const result = await CredentialService.rotateStale({}, rotating);
  assert.deepEqual(result, { stale: 5, rotated: 5, skipped: 0, failed: 0 });
  assert.equal(await CredentialService.countStale(rotating), 0);
  assert.equal(await Credential.countDocuments({ keyVersion: 2 }), 6);
  assert.equal(await Credential.countDocuments({ rotatedAt: { $ne: null } }), 5);

  // Step 4: previous key removed; everything still decrypts with version 2 only.
  const v2only = new CredentialCipher({ version: 2, keyBase64: K2 });
  for (const [i, ctx] of owners.entries()) assert.equal(await CredentialService.reveal(ctx, v2only), `secret-${i}`);
  assert.equal(await CredentialService.reveal({ ownerId: 'tenant-new', purpose: 'tenant-db-password' }, v2only), 'new-secret');

  // Running again is a no-op.
  assert.deepEqual(await CredentialService.rotateStale({}, rotating), { stale: 0, rotated: 0, skipped: 0, failed: 0 });
});

test('rotation without the old key fails safely and leaves records untouched', async () => {
  await Credential.deleteMany({});
  const v1 = new CredentialCipher({ version: 1, keyBase64: K1 });
  await CredentialService.store(tenantA, SECRET, v1);
  const before = await Credential.findOne({ ownerId: tenantA.ownerId }).lean();

  const missingPrevious = new CredentialCipher({ version: 2, keyBase64: K2 });
  const result = await CredentialService.rotateStale({}, missingPrevious);
  assert.deepEqual(result, { stale: 1, rotated: 0, skipped: 0, failed: 1 });
  const afterDoc = await Credential.findOne({ ownerId: tenantA.ownerId }).lean();
  assert.equal(afterDoc!.ciphertext, before!.ciphertext);
  assert.equal(afterDoc!.keyVersion, 1);
  await assert.rejects(CredentialService.reveal(tenantA, missingPrevious), { code: 'UNKNOWN_KEY_VERSION' });
});

test('rotation skips a record that changed after it was read', async () => {
  await Credential.deleteMany({});
  const v1 = new CredentialCipher({ version: 1, keyBase64: K1 });
  await CredentialService.store(tenantA, SECRET, v1);
  const rotating = new CredentialCipher({ version: 2, keyBase64: K2 }, [{ version: 1, keyBase64: K1 }]);

  // The rotation reads the record, then a concurrent store() writes a new secret.
  const readByRotation = await Credential.findOne({ ownerId: tenantA.ownerId }).lean();
  await CredentialService.store(tenantA, 'changed-meanwhile', v1);
  assert.equal(await CredentialService.rotateOne(readByRotation!, rotating), 'skipped');
  // The newer secret survives; the next run rotates it.
  assert.equal(await CredentialService.reveal(tenantA, rotating), 'changed-meanwhile');
  assert.deepEqual(await CredentialService.rotateStale({}, rotating), { stale: 1, rotated: 1, skipped: 0, failed: 0 });
  assert.equal(await CredentialService.reveal(tenantA, rotating), 'changed-meanwhile');
});

test('without CREDENTIAL_ENCRYPTION_KEY the shared cipher refuses to work (NOT_CONFIGURED)', async () => {
  const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const output = await new Promise<string>((resolve) => {
    const child = spawn('npx', ['tsx', 'tests/unit/fixtures/cipherFromEnv.ts'], {
      cwd: backend,
      shell: true,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', APP_ENV: 'test', PLATFORM_MONGODB_URI: 'mongodb://127.0.0.1:1/insuraa_platform_nokey_test' },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', () => resolve(out));
  });
  assert.match(output, /CODE=NOT_CONFIGURED/, output);
});
