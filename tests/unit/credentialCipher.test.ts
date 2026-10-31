/**
 * Unit tests for AES-256-GCM credential encryption (src/core/crypto/credentialCipher.ts).
 * Pure: explicit random keys, no environment, no database. All secrets are made-up test strings.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { CredentialCipher, CredentialCryptoError, CredentialContext, EncryptedCredential } from '../../src/core/crypto/credentialCipher.js';

const newKey = () => crypto.randomBytes(32).toString('base64');
const K1 = newKey();
const K2 = newKey();
const tenantA: CredentialContext = { ownerId: '665f1c2a9b1e8a0012345678', purpose: 'tenant-db-password' };
const tenantB: CredentialContext = { ownerId: '665f1c2a9b1e8a0087654321', purpose: 'tenant-db-password' };
const SECRET = 'Pa55-w0rd_for/tenant+A=';

/** Asserts fn throws a CredentialCryptoError with this code, and the message leaks nothing. */
const expectCode = (fn: () => unknown, code: string, mustNotContain: string[] = [SECRET, K1, K2]) => {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof CredentialCryptoError, 'expected CredentialCryptoError');
    assert.equal(err.code, code);
    const text = `${err.message} ${String(err.stack)} ${JSON.stringify(err)}`;
    for (const s of mustNotContain) assert.ok(!text.includes(s), 'error text leaked a secret');
    return true;
  });
};

/** Flips one bit of a base64 field. */
const flip = (b64: string, byte = 0): string => {
  const buf = Buffer.from(b64, 'base64');
  buf[byte] ^= 0x01;
  return buf.toString('base64');
};

test('encrypts and decrypts a credential (round trip, including unicode)', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  for (const value of [SECRET, 'x', 'पासवर्ड-🔐-密码', 'a'.repeat(4096)]) {
    const enc = cipher.encrypt(value, tenantA);
    assert.equal(cipher.decrypt(enc, tenantA), value);
  }
});

test('stored record holds no plaintext and has the right sizes', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const enc = cipher.encrypt(SECRET, tenantA);
  assert.deepEqual(Object.keys(enc).sort(), ['ciphertext', 'iv', 'keyVersion', 'tag']);
  assert.equal(enc.keyVersion, 1);
  assert.equal(Buffer.from(enc.iv, 'base64').length, 12);
  assert.equal(Buffer.from(enc.tag, 'base64').length, 16);
  assert.equal(Buffer.from(enc.ciphertext, 'base64').length, Buffer.byteLength(SECRET));
  const json = JSON.stringify(enc);
  assert.ok(!json.includes(SECRET) && !json.includes(Buffer.from(SECRET).toString('base64')));
});

test('every encryption uses a fresh random IV', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const ivs = new Set<string>();
  const cts = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const enc = cipher.encrypt(SECRET, tenantA);
    ivs.add(enc.iv);
    cts.add(enc.ciphertext);
  }
  assert.equal(ivs.size, 500, 'an IV was reused');
  assert.equal(cts.size, 500, 'same plaintext produced the same ciphertext');
});

test('tampered ciphertext is rejected', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const enc = cipher.encrypt(SECRET, tenantA);
  expectCode(() => cipher.decrypt({ ...enc, ciphertext: flip(enc.ciphertext) }, tenantA), 'DECRYPT_FAILED');
  expectCode(() => cipher.decrypt({ ...enc, ciphertext: flip(enc.ciphertext, 5) }, tenantA), 'DECRYPT_FAILED');
  // Truncated or extended ciphertext.
  const ct = Buffer.from(enc.ciphertext, 'base64');
  expectCode(() => cipher.decrypt({ ...enc, ciphertext: ct.subarray(0, ct.length - 1).toString('base64') }, tenantA), 'DECRYPT_FAILED');
  expectCode(() => cipher.decrypt({ ...enc, ciphertext: Buffer.concat([ct, Buffer.from([0])]).toString('base64') }, tenantA), 'DECRYPT_FAILED');
});

test('tampered IV is rejected', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const enc = cipher.encrypt(SECRET, tenantA);
  expectCode(() => cipher.decrypt({ ...enc, iv: flip(enc.iv) }, tenantA), 'DECRYPT_FAILED');
});

test('invalid authentication tags are rejected', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const enc = cipher.encrypt(SECRET, tenantA);
  // Wrong tag of the right length.
  expectCode(() => cipher.decrypt({ ...enc, tag: flip(enc.tag) }, tenantA), 'DECRYPT_FAILED');
  expectCode(() => cipher.decrypt({ ...enc, tag: crypto.randomBytes(16).toString('base64') }, tenantA), 'DECRYPT_FAILED');
  // Truncated tags (a classic GCM forgery shortcut) and wrong lengths are refused before decrypting.
  const tag = Buffer.from(enc.tag, 'base64');
  for (const len of [4, 8, 12, 15]) {
    expectCode(() => cipher.decrypt({ ...enc, tag: tag.subarray(0, len).toString('base64') }, tenantA), 'INVALID_FORMAT');
  }
  expectCode(() => cipher.decrypt({ ...enc, tag: Buffer.concat([tag, Buffer.from([1])]).toString('base64') }, tenantA), 'INVALID_FORMAT');
});

test('a ciphertext bound to one tenant cannot be decrypted for another (AAD)', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const enc = cipher.encrypt(SECRET, tenantA);
  expectCode(() => cipher.decrypt(enc, tenantB), 'DECRYPT_FAILED');
});

test('a ciphertext bound to one purpose cannot be used for another (AAD)', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const enc = cipher.encrypt(SECRET, tenantA);
  expectCode(() => cipher.decrypt(enc, { ownerId: tenantA.ownerId, purpose: 'atlas-service-account-secret' }), 'DECRYPT_FAILED');
});

test('changing the stored key version is detected', () => {
  const cipher = new CredentialCipher({ version: 2, keyBase64: K2 }, [{ version: 1, keyBase64: K1 }]);
  const enc = cipher.encrypt(SECRET, tenantA); // version 2
  expectCode(() => cipher.decrypt({ ...enc, keyVersion: 1 }, tenantA), 'DECRYPT_FAILED');
});

test('a different key cannot decrypt', () => {
  const enc = new CredentialCipher({ version: 1, keyBase64: K1 }).encrypt(SECRET, tenantA);
  const other = new CredentialCipher({ version: 1, keyBase64: K2 });
  expectCode(() => other.decrypt(enc, tenantA), 'DECRYPT_FAILED');
});

test('key versions: encrypt with current, decrypt old records, refuse unknown versions', () => {
  const v1 = new CredentialCipher({ version: 1, keyBase64: K1 });
  const old = v1.encrypt(SECRET, tenantA);

  const rotating = new CredentialCipher({ version: 2, keyBase64: K2 }, [{ version: 1, keyBase64: K1 }]);
  assert.deepEqual(rotating.versions, [1, 2]);
  assert.equal(rotating.decrypt(old, tenantA), SECRET);
  assert.equal(rotating.needsRotation(old), true);

  const fresh = rotating.encrypt(SECRET, tenantA);
  assert.equal(fresh.keyVersion, 2);
  assert.equal(rotating.needsRotation(fresh), false);

  const rotated = rotating.reencrypt(old, tenantA);
  assert.equal(rotated.keyVersion, 2);
  assert.notEqual(rotated.iv, old.iv);
  assert.equal(rotating.decrypt(rotated, tenantA), SECRET);

  // After the previous key is removed: new records work, an un-rotated old one fails loudly.
  const v2only = new CredentialCipher({ version: 2, keyBase64: K2 });
  assert.equal(v2only.decrypt(rotated, tenantA), SECRET);
  expectCode(() => v2only.decrypt(old, tenantA), 'UNKNOWN_KEY_VERSION');
  expectCode(() => v2only.decrypt({ ...old, keyVersion: 99 }, tenantA), 'UNKNOWN_KEY_VERSION');
});

test('keys must be base64 for exactly 32 bytes, with valid unique versions', () => {
  const bad = ['', 'short', 'k'.repeat(32), crypto.randomBytes(16).toString('base64'), crypto.randomBytes(33).toString('base64'), crypto.randomBytes(32).toString('hex'), crypto.randomBytes(32).toString('base64url').replace(/=+$/, '') + '-'];
  for (const keyBase64 of bad) expectCode(() => new CredentialCipher({ version: 1, keyBase64 }), 'INVALID_KEY', [keyBase64 || '\u0000']);
  expectCode(() => new CredentialCipher({ version: 0, keyBase64: K1 }), 'INVALID_KEY');
  expectCode(() => new CredentialCipher({ version: 1.5, keyBase64: K1 }), 'INVALID_KEY');
  expectCode(() => new CredentialCipher({ version: 1, keyBase64: K1 }, [{ version: 1, keyBase64: K2 }]), 'INVALID_KEY');
});

test('invalid inputs are refused before encrypting', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  expectCode(() => cipher.encrypt('', tenantA), 'INVALID_INPUT');
  expectCode(() => cipher.encrypt(SECRET, { ownerId: '', purpose: 'tenant-db-password' }), 'INVALID_INPUT');
  expectCode(() => cipher.encrypt(SECRET, { ownerId: 'a|b', purpose: 'tenant-db-password' }), 'INVALID_INPUT');
  expectCode(() => cipher.encrypt(SECRET, { ownerId: tenantA.ownerId, purpose: 'other' as never }), 'INVALID_INPUT');
});

test('malformed records are refused without decrypting', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const enc = cipher.encrypt(SECRET, tenantA);
  const cases: Partial<EncryptedCredential>[] = [
    { iv: 'not base64!' },
    { iv: Buffer.alloc(16).toString('base64') },
    { ciphertext: '' },
    { tag: undefined as never },
    { keyVersion: '1' as never },
  ];
  for (const change of cases) expectCode(() => cipher.decrypt({ ...enc, ...change }, tenantA), 'INVALID_FORMAT');
});

test('errors never contain the plaintext, key, ciphertext or tag', () => {
  const cipher = new CredentialCipher({ version: 1, keyBase64: K1 });
  const enc = cipher.encrypt(SECRET, tenantA);
  expectCode(() => cipher.decrypt({ ...enc, tag: flip(enc.tag) }, tenantB), 'DECRYPT_FAILED', [SECRET, K1, enc.ciphertext, enc.tag, enc.iv]);
});
