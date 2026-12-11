/**
 * Unit tests for environment validation (src/config/env.schema.ts) and log redaction
 * (src/config/redact.ts). Pure functions only: no .env, no database, no network.
 * Every secret-looking value below is a made-up test string.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { parseEnv, ParseEnvResult } from '../../src/config/env.schema.js';
import { describeError, redactMongoCredentials } from '../../src/config/redact.js';

const VALID_KEY = crypto.randomBytes(32).toString('base64');

const devEnv = (): Record<string, string | undefined> => ({
  APP_ENV: 'development',
  NODE_ENV: 'development',
  PLATFORM_MONGODB_URI: 'mongodb+srv://devuser:devpass@dev-cluster.example.mongodb.net/insuraa_platform_dev?retryWrites=true&w=majority',
  JWT_SECRET: 'a'.repeat(40),
  JWT_REFRESH_SECRET: 'b'.repeat(40),
});

const prodEnv = (): Record<string, string | undefined> => ({
  APP_ENV: 'production',
  NODE_ENV: 'production',
  PLATFORM_MONGODB_URI: 'mongodb+srv://produser:prodpass@prod-cluster.example.mongodb.net/insuraa_platform?retryWrites=true&w=majority',
  JWT_SECRET: 'c'.repeat(48),
  JWT_REFRESH_SECRET: 'd'.repeat(48),
  ATLAS_ORG_ID: 'ab'.repeat(12),
  ATLAS_SERVICE_ACCOUNT_CLIENT_ID: `mdb_sa_id_${'e'.repeat(24)}`,
  ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: `mdb_sa_sk_${'f'.repeat(30)}`,
  ATLAS_TENANT_ACCESS_CIDRS: '203.0.113.10/32',
  CREDENTIAL_ENCRYPTION_KEY: VALID_KEY,
});

const problemsOf = (result: ParseEnvResult): string[] => {
  assert.equal(result.ok, false, 'expected validation to fail');
  return result.ok ? [] : result.problems;
};
const hasProblem = (result: ParseEnvResult, name: string, fragment = '') =>
  problemsOf(result).some((p) => p.startsWith(`${name}:`) && p.includes(fragment));

// ---------------- valid configurations ----------------

test('valid development environment is accepted', () => {
  const result = parseEnv(devEnv());
  assert.equal(result.ok, true, result.ok ? '' : result.problems.join('; '));
  if (!result.ok) return;
  assert.equal(result.env.APP_ENV, 'development');
  assert.equal(result.env.PLATFORM_DB_NAME, 'insuraa_platform_dev');
  assert.deepEqual(result.env.ATLAS_TENANT_ACCESS_CIDRS, []);
  assert.equal(result.env.CREDENTIAL_ENCRYPTION_KEY_VERSION, 1);
  assert.equal(result.env.TRUST_PROXY_HOPS, 0);
});

test('valid production environment is accepted', () => {
  const result = parseEnv(prodEnv());
  assert.equal(result.ok, true, result.ok ? '' : result.problems.join('; '));
  if (!result.ok) return;
  assert.equal(result.env.APP_ENV, 'production');
  assert.equal(result.env.PLATFORM_DB_NAME, 'insuraa_platform');
  assert.deepEqual(result.env.ATLAS_TENANT_ACCESS_CIDRS, ['203.0.113.10/32']);
});

test('APP_ENV defaults to NODE_ENV outside production', () => {
  const result = parseEnv({ ...devEnv(), APP_ENV: undefined });
  assert.equal(result.ok && result.env.APP_ENV, 'development');
});

// ---------------- APP_ENV / NODE_ENV ----------------

test('APP_ENV and NODE_ENV mismatch is refused', () => {
  assert.ok(hasProblem(parseEnv({ ...devEnv(), NODE_ENV: 'production' }), 'APP_ENV', 'must equal NODE_ENV'));
  assert.ok(hasProblem(parseEnv({ ...prodEnv(), NODE_ENV: 'development' }), 'APP_ENV', 'must equal NODE_ENV'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), APP_ENV: 'test' }), 'APP_ENV', 'must equal NODE_ENV'));
});

test('NODE_ENV=production without APP_ENV is refused', () => {
  assert.ok(hasProblem(parseEnv({ ...prodEnv(), APP_ENV: undefined }), 'APP_ENV', 'required'));
});

test('unknown APP_ENV value is refused', () => {
  assert.ok(hasProblem(parseEnv({ ...devEnv(), APP_ENV: 'staging' }), 'APP_ENV'));
});

// ---------------- platform database ----------------

test('missing PLATFORM_MONGODB_URI is refused, with no fallback to MONGODB_URI', () => {
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: undefined }), 'PLATFORM_MONGODB_URI', 'is required'));
  const legacy = parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: undefined, MONGODB_URI: 'mongodb://localhost:27017/insuraa_platform_dev' });
  assert.ok(hasProblem(legacy, 'PLATFORM_MONGODB_URI', 'MONGODB_URI is no longer read'));
});

test('empty strings count as missing', () => {
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: '' }), 'PLATFORM_MONGODB_URI', 'is required'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: '   ' }), 'PLATFORM_MONGODB_URI', 'is required'));
  // An empty optional value falls back to its default instead of failing a format check.
  const result = parseEnv({ ...devEnv(), CREDENTIAL_ENCRYPTION_KEY: '', ATLAS_ORG_ID: '', TRUST_PROXY_HOPS: '' });
  assert.equal(result.ok, true, result.ok ? '' : result.problems.join('; '));
});

test('wrong database name for the environment is refused', () => {
  const uri = (db: string) => `mongodb+srv://u:p@c.example.mongodb.net/${db}?retryWrites=true`;
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: uri('insuraa_platform') }), 'PLATFORM_MONGODB_URI', '_dev'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: uri('insuraa') }), 'PLATFORM_MONGODB_URI', '_dev'));
  assert.ok(hasProblem(parseEnv({ ...prodEnv(), PLATFORM_MONGODB_URI: uri('insuraa_platform_dev') }), 'PLATFORM_MONGODB_URI', 'insuraa_platform'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), APP_ENV: 'test', NODE_ENV: 'test' }), 'PLATFORM_MONGODB_URI', '_test'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: 'mongodb+srv://u:p@c.example.mongodb.net/?retryWrites=true' }), 'PLATFORM_MONGODB_URI', 'database name'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: 'postgres://c/insuraa_platform_dev' }), 'PLATFORM_MONGODB_URI', 'mongodb://'));
});

test('production refuses a localhost platform database', () => {
  assert.ok(hasProblem(parseEnv({ ...prodEnv(), PLATFORM_MONGODB_URI: 'mongodb://localhost:27017/insuraa_platform' }), 'PLATFORM_MONGODB_URI', 'localhost'));
});

// ---------------- encryption key ----------------

test('encryption key must decode to exactly 32 bytes', () => {
  const bad = [
    'x'.repeat(30), // 30 plain characters
    'k'.repeat(32), // 32 characters, but base64 decodes to 24 bytes
    crypto.randomBytes(32).toString('hex'), // 64 hex characters decode as base64 to 48 bytes
    crypto.randomBytes(16).toString('base64'), // 16 bytes
    crypto.randomBytes(32).toString('base64url'), // url-safe alphabet is not accepted
  ];
  for (const key of bad) assert.ok(hasProblem(parseEnv({ ...devEnv(), CREDENTIAL_ENCRYPTION_KEY: key }), 'CREDENTIAL_ENCRYPTION_KEY', '32 bytes'));
  assert.equal(parseEnv({ ...devEnv(), CREDENTIAL_ENCRYPTION_KEY: VALID_KEY }).ok, true);
});

test('production requires the encryption key, Atlas credentials and access CIDRs', () => {
  for (const name of ['CREDENTIAL_ENCRYPTION_KEY', 'ATLAS_TENANT_ACCESS_CIDRS']) {
    assert.ok(hasProblem(parseEnv({ ...prodEnv(), [name]: undefined }), name, 'required in production'));
  }
  const noAtlas = parseEnv({ ...prodEnv(), ATLAS_ORG_ID: undefined, ATLAS_SERVICE_ACCOUNT_CLIENT_ID: undefined, ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: undefined });
  assert.ok(hasProblem(noAtlas, 'ATLAS_ORG_ID', 'required in production'));
});

test('previous key for rotation: both or neither, 32 bytes, different key and version', () => {
  const rotating = { CREDENTIAL_ENCRYPTION_KEY: VALID_KEY, CREDENTIAL_ENCRYPTION_KEY_VERSION: '2' };
  const previousKey = crypto.randomBytes(32).toString('base64');
  const ok = parseEnv({ ...devEnv(), ...rotating, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: previousKey, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION: '1' });
  assert.equal(ok.ok, true, ok.ok ? '' : ok.problems.join('; '));
  assert.equal(ok.ok && ok.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION, 1);

  assert.ok(hasProblem(parseEnv({ ...devEnv(), ...rotating, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: previousKey }), 'CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION', 'required'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), ...rotating, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION: '1' }), 'CREDENTIAL_ENCRYPTION_KEY_PREVIOUS', 'required'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), ...rotating, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: 'short', CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION: '1' }), 'CREDENTIAL_ENCRYPTION_KEY_PREVIOUS', '32 bytes'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), ...rotating, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: VALID_KEY, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION: '1' }), 'CREDENTIAL_ENCRYPTION_KEY_PREVIOUS', 'must differ'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), ...rotating, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: previousKey, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION: '2' }), 'CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION', 'must differ'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: previousKey, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION: '1' }), 'CREDENTIAL_ENCRYPTION_KEY', 'previous key'));
  const leak = problemsOf(parseEnv({ ...devEnv(), ...rotating, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: 'LeakPreviousKeyValue', CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION: '1' })).join('\n');
  assert.ok(!leak.includes('LeakPreviousKeyValue'));
});

// ---------------- network access ----------------

test('0.0.0.0/0 is refused', () => {
  assert.ok(hasProblem(parseEnv({ ...devEnv(), ATLAS_TENANT_ACCESS_CIDRS: '0.0.0.0/0' }), 'ATLAS_TENANT_ACCESS_CIDRS', '0.0.0.0/0'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), ATLAS_TENANT_ACCESS_CIDRS: '203.0.113.10/32, 0.0.0.0/0' }), 'ATLAS_TENANT_ACCESS_CIDRS', '0.0.0.0/0'));
});

test('ranges wider than /32 and malformed entries are refused', () => {
  for (const value of ['10.0.0.0/8', '203.0.113.0/24', '203.0.113.10/31', '203.0.113.10', '256.1.1.1/32', '0.0.0.0/32', 'example.com/32', '2001:db8::1/128']) {
    assert.ok(hasProblem(parseEnv({ ...devEnv(), ATLAS_TENANT_ACCESS_CIDRS: value }), 'ATLAS_TENANT_ACCESS_CIDRS'), value);
  }
});

test('valid /32 entries are normalized and de-duplicated', () => {
  const result = parseEnv({ ...devEnv(), ATLAS_TENANT_ACCESS_CIDRS: ' 203.0.113.10/32 ,198.51.100.7/32,203.0.113.10/32 ' });
  assert.equal(result.ok, true, result.ok ? '' : result.problems.join('; '));
  assert.deepEqual(result.ok && result.env.ATLAS_TENANT_ACCESS_CIDRS, ['203.0.113.10/32', '198.51.100.7/32']);
});

// ---------------- Atlas settings ----------------

test('Atlas service-account variables are all-or-nothing', () => {
  const partial = parseEnv({ ...devEnv(), ATLAS_ORG_ID: 'ab'.repeat(12) });
  assert.ok(hasProblem(partial, 'ATLAS_SERVICE_ACCOUNT_CLIENT_ID', 'required when any'));
  assert.ok(hasProblem(partial, 'ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET', 'required when any'));
});

test('the protected pre-existing organization is refused in every environment', () => {
  const protectedOrg = { ATLAS_ORG_ID: '674da5d37f7ee3091023127d' };
  assert.ok(hasProblem(parseEnv({ ...prodEnv(), ...protectedOrg }), 'ATLAS_ORG_ID', 'protected'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), ...protectedOrg }), 'ATLAS_ORG_ID', 'protected'));
});

test('ATLAS_API_BASE_URL must be https on cloud.mongodb.com', () => {
  for (const value of ['http://cloud.mongodb.com/api/atlas/v2', 'https://evil.example.com/api/atlas/v2', 'not a url']) {
    assert.ok(hasProblem(parseEnv({ ...devEnv(), ATLAS_API_BASE_URL: value }), 'ATLAS_API_BASE_URL'), value);
  }
});

test('JWT secrets keep their existing rules', () => {
  assert.ok(hasProblem(parseEnv({ ...devEnv(), JWT_SECRET: 'too-short' }), 'JWT_SECRET', '32'));
  assert.ok(hasProblem(parseEnv({ ...prodEnv(), JWT_SECRET: undefined }), 'JWT_SECRET', 'production'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), JWT_REFRESH_SECRET: 'a'.repeat(40) }), 'JWT_REFRESH_SECRET', 'differ'));
});

test('TRUST_PROXY_HOPS and the key version are validated', () => {
  assert.ok(hasProblem(parseEnv({ ...devEnv(), TRUST_PROXY_HOPS: '11' }), 'TRUST_PROXY_HOPS'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), TRUST_PROXY_HOPS: '-1' }), 'TRUST_PROXY_HOPS'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), CREDENTIAL_ENCRYPTION_KEY_VERSION: '0' }), 'CREDENTIAL_ENCRYPTION_KEY_VERSION'));
  const ok = parseEnv({ ...devEnv(), TRUST_PROXY_HOPS: '1', CREDENTIAL_ENCRYPTION_KEY_VERSION: '2' });
  assert.equal(ok.ok && ok.env.TRUST_PROXY_HOPS, 1);
  assert.equal(ok.ok && ok.env.CREDENTIAL_ENCRYPTION_KEY_VERSION, 2);
});

// ---------------- secret redaction ----------------

test('validation problems never contain the values that failed', () => {
  const leaks = {
    PLATFORM_MONGODB_URI: 'mongodb+srv://leakuser:LeakPassword123@leak-host.example.mongodb.net/insuraa_platform',
    JWT_SECRET: 'LeakyJwtSecret',
    JWT_REFRESH_SECRET: 'LeakyRefresh',
    ATLAS_ORG_ID: 'LeakOrgIdNotHex',
    ATLAS_SERVICE_ACCOUNT_CLIENT_ID: 'LeakClientId',
    ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: 'leak secret with spaces',
    CREDENTIAL_ENCRYPTION_KEY: 'LeakEncryptionKey30Characters!',
    ATLAS_TENANT_ACCESS_CIDRS: '0.0.0.0/0,198.51.100.0/24',
    APP_ENV: 'LeakEnv',
  };
  const text = problemsOf(parseEnv({ ...devEnv(), ...leaks })).join('\n');
  for (const value of ['leakuser', 'LeakPassword123', 'leak-host', 'LeakyJwtSecret', 'LeakyRefresh', 'LeakOrgIdNotHex', 'LeakClientId', 'leak secret', 'LeakEncryptionKey', '198.51.100.0', 'LeakEnv']) {
    assert.ok(!text.includes(value), `problem text leaked a value: ${value}`);
  }
  // A cross-field failure (wrong database) must not echo the URI either.
  const dbText = problemsOf(parseEnv({ ...devEnv(), PLATFORM_MONGODB_URI: leaks.PLATFORM_MONGODB_URI })).join('\n');
  assert.ok(!dbText.includes('LeakPassword123') && !dbText.includes('leak-host'));
});

test('MongoDB credentials are redacted from error text', () => {
  const text = 'failed for mongodb+srv://user:Sup3rSecret@host.example.net/db and mongodb://a:b@h1:27017,h2/x';
  const redacted = redactMongoCredentials(text);
  assert.ok(!redacted.includes('Sup3rSecret') && !redacted.includes('a:b@'));
  assert.ok(redacted.includes('mongodb+srv://<credentials>@host.example.net/db'));

  const err = Object.assign(new Error('auth failed: mongodb://admin:TopSecret@db.example.net/insuraa'), { code: 18 });
  const described = describeError(err);
  assert.ok(!described.includes('TopSecret') && !described.includes('admin:'));
  assert.ok(described.startsWith('Error: ') && described.endsWith('(code 18)'));
  assert.equal(describeError('a string'), 'Unknown error');
});

// ---- AI policy extraction settings (milestone 1) ----
test('AI extraction: off by default in production, on elsewhere; a missing key never stops the server', () => {
  const prod = parseEnv(prodEnv());
  assert.ok(prod.ok && prod.env.AI_EXTRACTION_ENABLED === false, 'production default is off');
  const dev = parseEnv(devEnv());
  assert.ok(dev.ok && dev.env.AI_EXTRACTION_ENABLED === true && dev.env.OPENAI_API_KEY === undefined, 'dev starts without a key');
  assert.ok(dev.ok && dev.warnings.some((w) => w.includes('OPENAI_API_KEY')), 'only a warning');
  const on = parseEnv({ ...prodEnv(), AI_EXTRACTION_ENABLED: 'true' });
  assert.ok(on.ok && on.env.AI_EXTRACTION_ENABLED === true);
  assert.ok(hasProblem(parseEnv({ ...devEnv(), AI_EXTRACTION_ENABLED: 'yes' }), 'AI_EXTRACTION_ENABLED'));
});

test('AI extraction: tests can only use a local OpenAI address; production needs https', () => {
  const testEnv = { ...devEnv(), APP_ENV: 'test', NODE_ENV: 'test', PLATFORM_MONGODB_URI: 'mongodb://127.0.0.1:27017/insuraa_platform_x_test?replicaSet=rs0' };
  const def = parseEnv(testEnv);
  assert.ok(def.ok && def.env.OPENAI_BASE_URL.startsWith('http://127.0.0.1'), 'test default is local and unroutable');
  assert.ok(hasProblem(parseEnv({ ...testEnv, OPENAI_BASE_URL: 'https://api.openai.com/v1' }), 'OPENAI_BASE_URL', 'localhost'));
  assert.ok(hasProblem(parseEnv({ ...prodEnv(), OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' }), 'OPENAI_BASE_URL', 'https'));
  const prod = parseEnv(prodEnv());
  assert.ok(prod.ok && prod.env.OPENAI_BASE_URL === 'https://api.openai.com/v1');
});

test('AI extraction: at most 12 pages, sane size and timeouts', () => {
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PDF_MAX_PAGES: '13' }), 'PDF_MAX_PAGES'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), PDF_MAX_PAGES: '0' }), 'PDF_MAX_PAGES'));
  const ok = parseEnv({ ...devEnv(), PDF_MAX_PAGES: '8' });
  assert.ok(ok.ok && ok.env.PDF_MAX_PAGES === 8, 'can be lowered');
  const d = parseEnv(devEnv());
  assert.ok(d.ok && d.env.PDF_MAX_PAGES === 12 && d.env.PDF_MAX_FILE_SIZE_MB === 25 && d.env.OPENAI_MODEL === 'gpt-4o-mini' && !('OPENAI_MODEL_ADVANCED' in d.env));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), OPENAI_REQUEST_TIMEOUT_MS: '10' }), 'OPENAI_REQUEST_TIMEOUT_MS'));
  assert.ok(hasProblem(parseEnv({ ...devEnv(), EXTRACTION_NODE_ID: 'bad id!' }), 'EXTRACTION_NODE_ID'));
});

test('virus scan: production defaults to clamav, refuses dev_skip, and accepts off with a warning', () => {
  const def = parseEnv(prodEnv());
  assert.ok(def.ok && def.env.MALWARE_SCAN_MODE === 'clamav');
  assert.ok(hasProblem(parseEnv({ ...prodEnv(), MALWARE_SCAN_MODE: 'dev_skip' }), 'MALWARE_SCAN_MODE', 'development only'));
  const off = parseEnv({ ...prodEnv(), MALWARE_SCAN_MODE: 'off' });
  assert.ok(off.ok, 'off starts in production');
  assert.equal(off.env.MALWARE_SCAN_MODE, 'off');
  assert.ok(off.warnings.some((w) => w.includes('MALWARE_SCAN_MODE=off') && w.includes('NOT checked')));
  const clam = parseEnv({ ...prodEnv(), MALWARE_SCAN_MODE: 'clamav' });
  assert.ok(clam.ok && !clam.warnings.some((w) => w.includes('MALWARE_SCAN_MODE')));
});
