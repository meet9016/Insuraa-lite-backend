/**
 * Pure environment validation: parseEnv(source) checks a plain object of variables and
 * returns either the typed config or a list of problems. It has no side effects (no dotenv,
 * no process.exit), so tests can call it directly; config/env.ts runs it on process.env.
 *
 * Rules beyond the field formats:
 * - empty or whitespace-only values count as missing
 * - APP_ENV must equal NODE_ENV; it is required when NODE_ENV=production
 * - PLATFORM_MONGODB_URI is required and its database name must match APP_ENV
 *   (production: insuraa_platform, development: *_dev, test: *_test); MONGODB_URI is not read
 * - Atlas service-account variables are all-or-nothing; production needs them, the
 *   encryption key and ATLAS_TENANT_ACCESS_CIDRS
 * - ATLAS_TENANT_ACCESS_CIDRS accepts single IPv4 addresses as /32 only (never 0.0.0.0/0)
 * - CREDENTIAL_ENCRYPTION_KEY must be base64 for exactly 32 bytes; during a key rotation,
 *   CREDENTIAL_ENCRYPTION_KEY_PREVIOUS (+ _PREVIOUS_VERSION) holds the old key, both or neither
 * - Google Drive storage (GOOGLE_DRIVE_STORAGE_MODE, default off): mock talks only to a localhost
 *   fake and never in production; live needs GOOGLE_DRIVE_COMPLIANCE_APPROVED=true, an approval
 *   reference, the OAuth client and an https redirect URI, and is refused in tests. In live mode a
 *   missing or wrong Google value is a warning (Drive unavailable, documents stay on the server),
 *   never a reason to refuse to start.
 *
 * Problem messages name the variable and the rule only. They never contain a value.
 */
import { z } from 'zod';

export const APP_ENVS = ['development', 'production', 'test'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

/** Built-in development JWT secrets; refused in production. */
export const DEV_JWT_SECRET = 'dev-only-access-secret-change-me-in-production-32+';
export const DEV_JWT_REFRESH_SECRET = 'dev-only-refresh-secret-change-me-in-production-32';

export const DEFAULT_ATLAS_API_BASE_URL = 'https://cloud.mongodb.com/api/atlas/v2';

export const PROVISIONING_MODES = ['off', 'mock', 'atlas'] as const;

export const GOOGLE_DRIVE_STORAGE_MODES = ['off', 'mock', 'live'] as const;
export const GOOGLE_CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/;
export type GoogleDriveStorageMode = (typeof GOOGLE_DRIVE_STORAGE_MODES)[number];
export type ProvisioningMode = (typeof PROVISIONING_MODES)[number];

/** Seconds in a duration such as 900, 15m, 12h or 30d. */
export const durationSeconds = (value: string): number => {
  const match = value.match(/^(\d+)([smhd]?)$/);
  if (!match) return NaN;
  const unit = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[match[2] as '' | 's' | 'm' | 'h' | 'd'];
  return Number(match[1]) * unit;
};

/** The production platform database name. Other environments must use a suffixed name. */
export const PRODUCTION_PLATFORM_DB = 'insuraa_platform';

/**
 * Atlas organizations the app must never provision into. This is the pre-existing personal
 * organization that also holds the Banquet and insuraa-dev projects. An ID, not a secret.
 */
export const PROTECTED_ATLAS_ORG_IDS: readonly string[] = ['674da5d37f7ee3091023127d'];

const int = (fallback: string, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .default(fallback)
    .refine((val) => /^\d+$/.test(val), { message: 'must be a whole number' })
    .transform((val) => parseInt(val, 10))
    .pipe(z.number().int().nonnegative().max(max, { message: `must be at most ${max}` }));

const envSchema = z.object({
  // Environment
  APP_ENV: z.enum(APP_ENVS, { message: `must be one of: ${APP_ENVS.join(', ')}` }).optional(),
  NODE_ENV: z.enum(APP_ENVS, { message: `must be one of: ${APP_ENVS.join(', ')}` }).default('development'),
  // Server
  PORT: int('5000', 65535),
  // Frontends allowed by CORS
  CLIENT_URL: z.string().url({ message: 'must be a URL' }).default('http://localhost:3000'),
  SUPERADMIN_CLIENT_URL: z.string().url({ message: 'must be a URL' }).default('http://localhost:3004'),
  // Platform database (checked in superRefine)
  PLATFORM_MONGODB_URI: z.string().optional(),
  // Atlas Administration API
  ATLAS_API_BASE_URL: z.string().default(DEFAULT_ATLAS_API_BASE_URL),
  ATLAS_ORG_ID: z.string().regex(/^[0-9a-f]{24}$/, { message: 'must be a 24-character hexadecimal Atlas organization ID' }).optional(),
  ATLAS_SERVICE_ACCOUNT_CLIENT_ID: z
    .string()
    .regex(/^mdb_sa_id_\S+$/, { message: 'must be an Atlas service-account client ID (starts with mdb_sa_id_)' })
    .optional(),
  ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: z
    .string()
    .regex(/^\S{16,}$/, { message: 'must be at least 16 characters with no spaces' })
    .optional(),
  ATLAS_TENANT_ACCESS_CIDRS: z.string().optional(),
  // Credential encryption
  CREDENTIAL_ENCRYPTION_KEY: z.string().optional(),
  CREDENTIAL_ENCRYPTION_KEY_VERSION: int('1').pipe(z.number().min(1, { message: 'must be 1 or more' })),
  // Only during a key rotation: the key (and its version) that older records were encrypted with.
  CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: z.string().optional(),
  CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION: z
    .string()
    .regex(/^\d+$/, { message: 'must be a whole number' })
    .transform((val) => parseInt(val, 10))
    .pipe(z.number().int().min(1, { message: 'must be 1 or more' }))
    .optional(),
  // Auth
  JWT_SECRET: z.string().min(32, { message: 'must be at least 32 characters' }).default(DEV_JWT_SECRET),
  // Access-token lifetime (e.g. 15m). Production allows at most 15 minutes.
  JWT_EXPIRES_IN: z.string().regex(/^\d+[smhd]?$/, { message: 'must look like 900, 15m, 1h or 7d' }).default('15m'),
  JWT_REFRESH_SECRET: z.string().min(32, { message: 'must be at least 32 characters' }).default(DEV_JWT_REFRESH_SECRET),
  // Device session lifetime (the refresh cookie), e.g. 30d.
  JWT_REFRESH_EXPIRES_IN: z.string().regex(/^\d+[smhd]?$/, { message: 'must look like 3600, 12h or 30d' }).default('30d'),
  // Rate limiting and proxies
  RATE_LIMIT_WINDOW_MS: int('900000'),
  RATE_LIMIT_MAX_REQUESTS: int('1000'),
  AUTH_RATE_LIMIT_MAX_REQUESTS: int('20'),
  // Registration abuse limits. Per IP: registrations started per hour. Per email address
  // (whatever the IP): confirmation emails per hour and per day, across all registrations.
  REGISTRATION_START_LIMIT_PER_HOUR: int('10'),
  REGISTRATION_MESSAGES_PER_HOUR: int('5'),
  REGISTRATION_MESSAGES_PER_DAY: int('10'),
  TRUST_PROXY_HOPS: int('0', 10),
  // Free trial
  TRIAL_DAYS: int('7'),
  TRIAL_MAX_USERS: int('3'),
  TRIAL_MAX_CUSTOMERS: int('100'),
  // Trial allowances (backend-enforced). A policy counts when created; deleting it gives nothing back.
  TRIAL_POLICY_QUOTA: int('50'),
  TRIAL_AI_CREDITS: int('50'),
  // After a trial ends the company is blocked but its data is kept this many days; then the client
  // becomes CLEANUP_ELIGIBLE. Nothing is ever deleted without a Super Admin's confirmation.
  TRIAL_RETENTION_DAYS: int('14', 3650).pipe(z.number().min(1, { message: 'must be at least 1' })),
  // "Trial ends soon" state and email this many days before the end.
  TRIAL_EXPIRING_DAYS: int('2', 30),
  // How often the lifecycle job checks trials and retention periods.
  LIFECYCLE_JOB_INTERVAL_MS: int('300000').pipe(z.number().min(1000, { message: 'must be at least 1000' })),
  // Shown to blocked companies (e.g. "support@insuraa.com or +91 ..."). Optional.
  SUPPORT_CONTACT: z.string().trim().min(3).max(200).optional(),
  // Registration verification providers. Development default for GST: dev-accept (format + checksum only).
  // Production default: disabled, and dev-accept is refused there.
  GST_VERIFICATION_PROVIDER: z.enum(['dev-accept', 'disabled'], { message: 'must be dev-accept or disabled (no real GST provider is connected yet)' }).optional(),
  // Pincode lookup: India Post's public API (no key) or disabled (format check only).
  PINCODE_PROVIDER: z.enum(['india-post', 'disabled'], { message: 'must be india-post or disabled' }).default('india-post'),
  PINCODE_API_URL: z.string().url().default('https://api.postalpincode.in/pincode'),
  // Background jobs (turn off on all but one instance if you run several)
  RUN_JOBS: z.enum(['true', 'false'], { message: 'must be true or false' }).default('true').transform((val) => val === 'true'),
  // Tenant provisioning: off (new clients use the shared legacy database), mock (a local mock
  // Atlas API on localhost; never in production) or atlas (the real Atlas API; needs approval).
  PROVISIONING_MODE: z.enum(PROVISIONING_MODES, { message: `must be one of: ${PROVISIONING_MODES.join(', ')}` }).default('off'),
  // Must be exactly "true" before PROVISIONING_MODE=atlas may call the real Atlas API.
  ATLAS_LIVE_PROVISIONING_APPROVED: z.enum(['true', 'false'], { message: 'must be true or false' }).default('false').transform((v) => v === 'true'),
  PROVISIONING_REGION: z.string().regex(/^[A-Z][A-Z0-9_]{1,40}$/, { message: 'must be an Atlas region such as AP_SOUTH_1' }).default('AP_SOUTH_1'),
  PROVISIONING_WORKER_INTERVAL_MS: int('5000').pipe(z.number().min(200, { message: 'must be at least 200' })),
  PROVISIONING_RETRY_BASE_MS: int('10000').pipe(z.number().min(50, { message: 'must be at least 50' })),
  PROVISIONING_CAPACITY_RETRY_MS: int('1800000').pipe(z.number().min(100, { message: 'must be at least 100' })),
  // Per-request timeout for Atlas API calls.
  ATLAS_HTTP_TIMEOUT_MS: int('20000').pipe(z.number().min(500, { message: 'must be at least 500' }).max(120000, { message: 'must be at most 120000' })),
  // Window in which a just-rotated refresh token is still accepted (parallel tabs). 0-60000 ms.
  SESSION_ROTATION_GRACE_MS: int('30000', 60000),
  // X-Tenant-Id tab binding: require (mismatch or missing header refused) or warn (missing header
  // allowed and logged; a mismatch is always refused). warn is a temporary rollout setting only.
  TENANT_HEADER_MODE: z.enum(['require', 'warn'], { message: 'must be require or warn' }).default('require'),
  // ---- Email (SMTP, every environment except APP_ENV=test; see modules/platform/email) ----
  SMTP_HOST: z.string().trim().regex(/^[A-Za-z0-9.-]{1,253}$/, { message: 'must be a host name such as smtp.gmail.com' }).optional(),
  SMTP_PORT: int('587', 65535).pipe(z.number().min(1, { message: 'must be a port number' })),
  // true = TLS from the first byte (port 465); false = STARTTLS upgrade (port 587). Default: port === 465.
  SMTP_SECURE: z.enum(['true', 'false'], { message: 'must be true or false' }).optional(),
  SMTP_USER: z.string().trim().max(254).optional(),
  SMTP_PASSWORD: z.string().max(512).optional(),
  SMTP_FROM_NAME: z.string().trim().regex(/^[^\r\n<>"]{1,80}$/, { message: 'must be a plain name (no line breaks, <, > or ")' }).default('Insuraa'),
  SMTP_FROM_EMAIL: z.string().trim().email({ message: 'must be an email address' }).optional(),
  SMTP_REPLY_TO: z.string().trim().email({ message: 'must be an email address' }).optional(),
  // false = each email is sent while the request waits (still recorded and retried); default true (false in tests).
  EMAIL_QUEUE_ENABLED: z.enum(['true', 'false'], { message: 'must be true or false' }).optional(),
  // Further attempts after the first one fails with a temporary error (exponential backoff).
  EMAIL_RETRY_LIMIT: int('3', 10),
  EMAIL_WORKER_CONCURRENCY: int('5', 20).pipe(z.number().min(1, { message: 'must be at least 1' })),
  // Public https base where /email-assets/* (logo, banners) can be fetched by any mail client, e.g.
  // https://api.insuraa.com/email-assets. Not set (or a local address): images travel inside each email.
  EMAIL_ASSET_BASE_URL: z.string().url({ message: 'must be a URL' }).optional(),
  // ---- AI policy extraction (backend only; never in a frontend variable) ----
  // Default: false in production (needs business approval for customer data), true elsewhere.
  AI_EXTRACTION_ENABLED: z.enum(['true', 'false'], { message: 'must be true or false' }).optional(),
  // Missing key never stops the server: extraction then answers 503 AI_EXTRACTION_NOT_CONFIGURED.
  OPENAI_API_KEY: z.string().trim().min(20, { message: 'looks too short to be an API key' }).optional(),
  // Default https://api.openai.com/v1; in tests a local address only (tests can never reach OpenAI).
  OPENAI_BASE_URL: z.string().url({ message: 'must be a URL' }).optional(),
  // The one model used for every extraction (text and scanned PDFs). No advanced-model fallback.
  OPENAI_MODEL: z.string().regex(/^[A-Za-z0-9._:-]{1,80}$/, { message: 'must be a model name' }).default('gpt-4o-mini'),
  OPENAI_REQUEST_TIMEOUT_MS: int('120000', 600000).pipe(z.number().min(1000, { message: 'must be at least 1000' })),
  // At most 12, always: the first-12-pages rule can be lowered here, never raised.
  PDF_MAX_PAGES: int('12', 12).pipe(z.number().min(1, { message: 'must be at least 1' })),
  PDF_MAX_FILE_SIZE_MB: int('25', 100).pipe(z.number().min(1, { message: 'must be at least 1' })),
  // Temporary upload folder (default: <OS temp>/insuraa-extractions). Files live only while a job runs.
  EXTRACTION_TMP_DIR: z.string().trim().min(1).optional(),
  /** How many PDFs one server reads at the same time (each is a separate AI request). */
  EXTRACTION_CONCURRENCY: int('3', 10).pipe(z.number().min(1, { message: 'must be at least 1' })),
  EXTRACTION_JOB_TIMEOUT_MS: int('300000', 3600000).pipe(z.number().min(10000, { message: 'must be at least 10000' })),
  // Fixed instance id (default: the machine hostname). Jobs are processed only by the instance holding their file.
  // Saved policy PDFs (permanent): a folder on this server, one subfolder per company. Back it up.
  POLICY_DOCUMENTS_DIR: z.string().trim().min(1).default('storage/policy-documents'),
  // Insuraa Customer app. Invitation validity in hours (default 3 days, at most 30 days).
  CUSTOMER_INVITE_TTL_HOURS: int('72', 720).pipe(z.number().min(1, { message: 'must be at least 1' })),
  // Base of the invitation link emailed to customers (<base>/app-invite/<token>); the app opens it as
  // an App Link / Universal Link once that HTTPS domain is configured. Default: CLIENT_URL.
  CUSTOMER_APP_LINK_BASE: z.string().url({ message: 'must be a URL' }).optional(),
  // Customer document vault: private folder on THIS server (never served statically; back it up),
  // temporary upload folder (default <OS temp>/insuraa-customer-uploads), limits and deleted-file retention.
  CUSTOMER_DOCUMENTS_DIR: z.string().trim().min(1).default('storage/customer-documents'),
  CUSTOMER_UPLOAD_TMP_DIR: z.string().trim().min(1).optional(),
  CUSTOMER_UPLOAD_MAX_MB: int('10', 50).pipe(z.number().min(1, { message: 'must be at least 1' })),
  CUSTOMER_VAULT_QUOTA_MB: int('500', 10000).pipe(z.number().min(1, { message: 'must be at least 1' })),
  VAULT_DELETE_RETENTION_DAYS: int('30', 3650),
  // Malware scanning of uploads: clamav (clamd INSTREAM) or dev_skip (development/test only).
  // clamav: every upload is scanned by clamd. off: no scan (allowed in production, with a warning at
  // start-up; file type and size checks still run). dev_skip: development only.
  MALWARE_SCAN_MODE: z.enum(['clamav', 'dev_skip', 'off']).optional(),
  CLAMAV_HOST: z.string().trim().min(1).default('127.0.0.1'),
  CLAMAV_PORT: int('3310', 65535),
  // Push notifications: outbox (development: kept in memory, readable at /api/dev/push) or disabled.
  // A real provider (e.g. FCM) needs its credentials and a transport class (not configured yet).
  PUSH_TRANSPORT: z.enum(['outbox', 'disabled']).optional(),
  // Google Drive document storage, compliance-gated (docs/GOOGLE-DRIVE-COMPLIANCE.md).
  // off (default): not used at all (no connection, no copy; every document on the server).
  // mock: a localhost fake Google for development/tests (npm run dev:mock-drive).
  // live: the real Google APIs, once GOOGLE_DRIVE_COMPLIANCE_APPROVED=true, a reference and the OAuth
  // client are set. A missing or wrong Google value never stops the server: it prints a warning and
  // Drive stays unavailable (documents stay on this server) until the value is fixed.
  GOOGLE_DRIVE_STORAGE_MODE: z.enum(GOOGLE_DRIVE_STORAGE_MODES, { message: `must be one of: ${GOOGLE_DRIVE_STORAGE_MODES.join(', ')}` }).default('off'),
  GOOGLE_DRIVE_COMPLIANCE_APPROVED: z.enum(['true', 'false'], { message: 'must be true or false' }).default('false').transform((v) => v === 'true'),
  // Who approved turning live Drive storage on, and when (free text); needed with live.
  GOOGLE_DRIVE_APPROVAL_REFERENCE: z.string().trim().max(200).optional(),
  // Checked in parseEnv: a wrong value is dropped with a warning instead of stopping the server.
  GOOGLE_OAUTH_CLIENT_ID: z.string().trim().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().trim().optional(),
  // Fixed callback: <API origin>/api/v1/storage/google-drive/callback (production: https://mini.insuraa.in/api/v1/storage/google-drive/callback)
  GOOGLE_DRIVE_OAUTH_REDIRECT_URI: z.string().trim().optional(),
  // mock only: base URL of the fake Drive (must be localhost). Never set with live.
  GOOGLE_DRIVE_API_BASE_URL: z.string().url({ message: 'must be a URL' }).optional(),
  // Move documents still on the server (stored before Drive was connected, or while it was
  // disconnected or full) to the agency's Drive in the background, freeing the server. Default on.
  GOOGLE_DRIVE_MOVE_EXISTING: z.enum(['true', 'false'], { message: 'must be true or false' }).default('true').transform((v) => v === 'true'),
  // Short-lived, in-memory copies of documents read from Google Drive (storage/documentCache.ts), so a
  // document opened again is not fetched from Google again. Memory only, never written to disk; per
  // server process; keyed by agency, account, file and checksum. 0 MB turns it off.
  DOCUMENT_CACHE_MB: int('64', 2048),
  // Larger documents are streamed from Google every time and never kept.
  DOCUMENT_CACHE_MAX_FILE_MB: int('8', 50),
  // How long a kept copy may be served (seconds).
  DOCUMENT_CACHE_TTL_SECONDS: int('900', 86400),
  // How long Google's answer "this file is still ours, unchanged, not in the trash" is trusted before
  // it is asked again (seconds). A file trashed in Drive can still be opened for at most this long.
  DRIVE_VERIFY_TTL_SECONDS: int('300', 3600),
  EXTRACTION_NODE_ID: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, { message: 'may only use letters, digits, . _ - (max 64)' }).optional(),
  // Mini payment service (Razorpay) integration for the Super Admin payments list.
  PAYMENT_API_URL: z.string().url({ message: 'must be a URL' }).optional(),
  PAYMENT_INTERNAL_KEY: z.string().trim().min(1).optional(),
});

type RawEnv = z.infer<typeof envSchema>;

export type Env = Omit<RawEnv, 'APP_ENV' | 'PLATFORM_MONGODB_URI' | 'ATLAS_TENANT_ACCESS_CIDRS' | 'GST_VERIFICATION_PROVIDER' | 'AI_EXTRACTION_ENABLED' | 'OPENAI_BASE_URL' | 'MALWARE_SCAN_MODE' | 'PUSH_TRANSPORT' | 'SMTP_SECURE' | 'EMAIL_QUEUE_ENABLED' | 'SMTP_FROM_EMAIL'> & {
  SMTP_SECURE: boolean;
  EMAIL_QUEUE_ENABLED: boolean;
  /** Sender address: SMTP_FROM_EMAIL, else SMTP_USER when that is an email address. */
  SMTP_FROM_EMAIL?: string;
  MALWARE_SCAN_MODE: 'clamav' | 'dev_skip' | 'off';
  PUSH_TRANSPORT: 'outbox' | 'disabled';
  AI_EXTRACTION_ENABLED: boolean;
  OPENAI_BASE_URL: string;
  APP_ENV: AppEnv;
  PLATFORM_MONGODB_URI: string;
  /** Database name taken from PLATFORM_MONGODB_URI, already checked against APP_ENV. */
  PLATFORM_DB_NAME: string;
  /** Normalized list of a.b.c.d/32 entries; empty when not set. */
  ATLAS_TENANT_ACCESS_CIDRS: string[];
  GST_VERIFICATION_PROVIDER: 'dev-accept' | 'disabled';
};

export type ParseEnvResult = { ok: true; env: Env; warnings: string[] } | { ok: false; problems: string[] };

/** Splits a MongoDB URI into host list and database name without exposing credentials. */
export const parseMongoUri = (uri: string): { hosts: string[]; dbName: string } | null => {
  const match = uri.match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)(?:\/([^?]*))?/);
  if (!match) return null;
  return { hosts: match[1].split(',').map((h) => h.replace(/:\d+$/, '').toLowerCase()), dbName: decodeURIComponent(match[2] ?? '') };
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Checks one access-list entry. Returns an error message, or null when it is a valid /32. */
export const checkCidr = (entry: string): string | null => {
  if (entry === '0.0.0.0/0') return 'must never contain 0.0.0.0/0 (open to the whole internet)';
  const match = entry.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (!match) return 'entries must look like 203.0.113.10/32 (IPv4 with /32)';
  const octets = match.slice(1, 5).map(Number);
  if (octets.some((o) => o > 255)) return 'contains an invalid IPv4 address';
  if (Number(match[5]) !== 32) return 'entries must be single addresses (/32); wider ranges are not allowed';
  if (octets.every((o) => o === 0)) return 'must not contain 0.0.0.0';
  return null;
};

/** True when the value is standard base64 that decodes to exactly 32 bytes. */
export const isBase64Key32 = (value: string): boolean => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value;
};

/** Empty or whitespace-only strings are treated as missing. */
const dropBlank = (source: Record<string, string | undefined>): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(source).map(([key, value]) => [key, value === undefined || value.trim() === '' ? undefined : value]));

export const parseEnv = (source: Record<string, string | undefined>): ParseEnvResult => {
  const input = dropBlank(source);
  const parsed = envSchema.safeParse(input);
  if (!parsed.success) {
    // Only the variable name and the rule; zod's input value is never printed.
    return { ok: false, problems: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) };
  }

  const data = parsed.data;
  const problems: string[] = [];
  const warnings: string[] = [];
  const add = (name: string, message: string) => problems.push(`${name}: ${message}`);

  // ---- APP_ENV / NODE_ENV ----
  if (!data.APP_ENV && data.NODE_ENV === 'production') add('APP_ENV', 'is required when NODE_ENV=production');
  if (data.APP_ENV && data.APP_ENV !== data.NODE_ENV) add('APP_ENV', 'must equal NODE_ENV (development, production or test)');
  const appEnv: AppEnv = data.APP_ENV ?? data.NODE_ENV;

  // ---- Platform database ----
  let dbName = '';
  if (!data.PLATFORM_MONGODB_URI) {
    add('PLATFORM_MONGODB_URI', input.MONGODB_URI ? 'is required (MONGODB_URI is no longer read; set PLATFORM_MONGODB_URI instead)' : 'is required');
  } else {
    const uri = parseMongoUri(data.PLATFORM_MONGODB_URI);
    if (!uri) {
      add('PLATFORM_MONGODB_URI', 'must start with mongodb:// or mongodb+srv://');
    } else {
      dbName = uri.dbName;
      if (!dbName) add('PLATFORM_MONGODB_URI', 'must include the database name in the path (for example .../insuraa_platform_dev)');
      else if (!/^[A-Za-z0-9_-]{1,38}$/.test(dbName)) add('PLATFORM_MONGODB_URI', 'database name may only use letters, digits, _ and - (max 38)');
      else if (appEnv === 'production' && dbName !== PRODUCTION_PLATFORM_DB) add('PLATFORM_MONGODB_URI', `database must be ${PRODUCTION_PLATFORM_DB} when APP_ENV=production`);
      else if (appEnv === 'development' && !dbName.endsWith('_dev')) add('PLATFORM_MONGODB_URI', 'database name must end with _dev when APP_ENV=development');
      else if (appEnv === 'test' && !dbName.endsWith('_test')) add('PLATFORM_MONGODB_URI', 'database name must end with _test when APP_ENV=test');
      if (appEnv === 'production' && uri.hosts.some((h) => LOCAL_HOSTS.has(h))) add('PLATFORM_MONGODB_URI', 'must not point to localhost when APP_ENV=production');
    }
  }
  if (input.MONGODB_URI && data.PLATFORM_MONGODB_URI) warnings.push('MONGODB_URI is set but no longer read; the platform database comes from PLATFORM_MONGODB_URI.');

  // ---- Atlas Administration API ----
  // mock mode talks to a local mock Atlas server only; every other mode to the real Atlas host.
  try {
    const url = new URL(data.ATLAS_API_BASE_URL);
    if (data.PROVISIONING_MODE === 'mock') {
      if (!LOCAL_HOSTS.has(url.hostname)) add('ATLAS_API_BASE_URL', 'must point to localhost when PROVISIONING_MODE=mock');
    } else if (url.protocol !== 'https:' || url.hostname !== 'cloud.mongodb.com') {
      add('ATLAS_API_BASE_URL', 'must be an https URL on cloud.mongodb.com');
    }
  } catch {
    add('ATLAS_API_BASE_URL', 'must be a URL');
  }

  const atlasNames = ['ATLAS_ORG_ID', 'ATLAS_SERVICE_ACCOUNT_CLIENT_ID', 'ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET'] as const;
  const atlasSet = atlasNames.filter((name) => data[name] !== undefined);
  if (atlasSet.length > 0 && atlasSet.length < atlasNames.length) {
    for (const name of atlasNames) if (data[name] === undefined) add(name, 'is required when any Atlas service-account variable is set');
  }
  if (data.ATLAS_ORG_ID && PROTECTED_ATLAS_ORG_IDS.includes(data.ATLAS_ORG_ID)) {
    add('ATLAS_ORG_ID', 'points to a protected organization that must not be used for provisioning');
  }

  // ---- Network access for tenant clusters ----
  const cidrs: string[] = [];
  if (data.ATLAS_TENANT_ACCESS_CIDRS !== undefined) {
    const entries = data.ATLAS_TENANT_ACCESS_CIDRS.split(',').map((e) => e.trim()).filter(Boolean);
    if (entries.length === 0) add('ATLAS_TENANT_ACCESS_CIDRS', 'must list at least one a.b.c.d/32 entry when set');
    const messages = new Set<string>();
    for (const entry of entries) {
      const error = checkCidr(entry);
      if (error) messages.add(error);
      else if (!cidrs.includes(entry)) cidrs.push(entry);
    }
    for (const message of messages) add('ATLAS_TENANT_ACCESS_CIDRS', message);
  }

  // ---- Credential encryption ----
  if (data.CREDENTIAL_ENCRYPTION_KEY !== undefined && !isBase64Key32(data.CREDENTIAL_ENCRYPTION_KEY)) {
    add('CREDENTIAL_ENCRYPTION_KEY', 'must be base64 that decodes to exactly 32 bytes (44 characters)');
  }
  const previousKey = data.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS;
  const previousVersion = data.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION;
  if (previousKey !== undefined || previousVersion !== undefined) {
    if (previousKey === undefined) add('CREDENTIAL_ENCRYPTION_KEY_PREVIOUS', 'is required when CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION is set');
    if (previousVersion === undefined) add('CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION', 'is required when CREDENTIAL_ENCRYPTION_KEY_PREVIOUS is set');
    if (data.CREDENTIAL_ENCRYPTION_KEY === undefined) add('CREDENTIAL_ENCRYPTION_KEY', 'is required while a previous key is configured');
    if (previousKey !== undefined && !isBase64Key32(previousKey)) {
      add('CREDENTIAL_ENCRYPTION_KEY_PREVIOUS', 'must be base64 that decodes to exactly 32 bytes (44 characters)');
    }
    if (previousKey !== undefined && previousKey === data.CREDENTIAL_ENCRYPTION_KEY) {
      add('CREDENTIAL_ENCRYPTION_KEY_PREVIOUS', 'must differ from CREDENTIAL_ENCRYPTION_KEY');
    }
    if (previousVersion !== undefined && previousVersion === data.CREDENTIAL_ENCRYPTION_KEY_VERSION) {
      add('CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION', 'must differ from CREDENTIAL_ENCRYPTION_KEY_VERSION');
    }
  }

  // ---- Production requirements ----
  if (appEnv === 'production') {
    if (input.JWT_SECRET === undefined || data.JWT_SECRET === DEV_JWT_SECRET) add('JWT_SECRET', 'needs a real value in production');
    if (input.JWT_REFRESH_SECRET === undefined || data.JWT_REFRESH_SECRET === DEV_JWT_REFRESH_SECRET) add('JWT_REFRESH_SECRET', 'needs a real value in production');
    for (const name of atlasNames) if (data[name] === undefined && atlasSet.length === 0) add(name, 'is required in production');
    if (data.CREDENTIAL_ENCRYPTION_KEY === undefined) add('CREDENTIAL_ENCRYPTION_KEY', 'is required in production');
    if (data.ATLAS_TENANT_ACCESS_CIDRS === undefined) add('ATLAS_TENANT_ACCESS_CIDRS', 'is required in production');
  }
  if (data.JWT_SECRET === data.JWT_REFRESH_SECRET) add('JWT_REFRESH_SECRET', 'must differ from JWT_SECRET');

  // ---- Sessions ----
  const accessSeconds = durationSeconds(data.JWT_EXPIRES_IN);
  if (appEnv === 'production' && accessSeconds > 15 * 60) add('JWT_EXPIRES_IN', 'must be at most 15m in production');
  else if (accessSeconds > 15 * 60) warnings.push('JWT_EXPIRES_IN is longer than 15 minutes; production refuses this.');
  if (durationSeconds(data.JWT_REFRESH_EXPIRES_IN) <= accessSeconds) add('JWT_REFRESH_EXPIRES_IN', 'must be longer than JWT_EXPIRES_IN');

  // ---- Provisioning ----
  if (data.PROVISIONING_MODE !== 'off') {
    for (const name of atlasNames) if (data[name] === undefined) add(name, `is required when PROVISIONING_MODE=${data.PROVISIONING_MODE}`);
    if (data.CREDENTIAL_ENCRYPTION_KEY === undefined) add('CREDENTIAL_ENCRYPTION_KEY', `is required when PROVISIONING_MODE=${data.PROVISIONING_MODE}`);
    if (cidrs.length === 0) add('ATLAS_TENANT_ACCESS_CIDRS', `is required when PROVISIONING_MODE=${data.PROVISIONING_MODE}`);
  }
  if (data.PROVISIONING_MODE === 'mock' && appEnv === 'production') add('PROVISIONING_MODE', 'mock is not allowed when APP_ENV=production');
  if (data.PROVISIONING_MODE === 'atlas' && !data.ATLAS_LIVE_PROVISIONING_APPROVED) {
    add('PROVISIONING_MODE', 'atlas (real Atlas API) needs ATLAS_LIVE_PROVISIONING_APPROVED=true after explicit approval');
  }
  // ---- Google Drive storage (compliance-gated scaffold) ----
  const driveMode = data.GOOGLE_DRIVE_STORAGE_MODE;
  if (driveMode === 'mock') {
    if (appEnv === 'production') add('GOOGLE_DRIVE_STORAGE_MODE', 'mock is not allowed when APP_ENV=production');
    if (!data.GOOGLE_DRIVE_API_BASE_URL) add('GOOGLE_DRIVE_API_BASE_URL', 'is required when GOOGLE_DRIVE_STORAGE_MODE=mock (a localhost fake Drive)');
    else if (!LOCAL_HOSTS.has(new URL(data.GOOGLE_DRIVE_API_BASE_URL).hostname)) add('GOOGLE_DRIVE_API_BASE_URL', 'must point to localhost when GOOGLE_DRIVE_STORAGE_MODE=mock');
  }
  // Google OAuth client values: a wrong one is dropped (Drive then answers "not configured").
  const googleIssues: string[] = [];
  let googleClientId = data.GOOGLE_OAUTH_CLIENT_ID || undefined;
  let googleClientSecret = data.GOOGLE_OAUTH_CLIENT_SECRET || undefined;
  let googleRedirect = data.GOOGLE_DRIVE_OAUTH_REDIRECT_URI || undefined;
  if (googleClientId && !GOOGLE_CLIENT_ID_PATTERN.test(googleClientId)) {
    googleIssues.push('GOOGLE_OAUTH_CLIENT_ID is not a Google OAuth client id (...apps.googleusercontent.com)');
    googleClientId = undefined;
  }
  if (googleClientSecret && googleClientSecret.length < 10) {
    googleIssues.push('GOOGLE_OAUTH_CLIENT_SECRET is too short');
    googleClientSecret = undefined;
  }
  if (googleRedirect) {
    let url: URL | null = null;
    try {
      url = new URL(googleRedirect);
    } catch {
      url = null;
    }
    if (!url || (driveMode === 'live' && url.protocol !== 'https:')) {
      googleIssues.push(`GOOGLE_DRIVE_OAUTH_REDIRECT_URI ${url ? 'must be https in live mode' : 'is not a URL'}`);
      googleRedirect = undefined;
    }
  }
  if (driveMode === 'live') {
    if (appEnv === 'test') add('GOOGLE_DRIVE_STORAGE_MODE', 'live is refused when APP_ENV=test (tests never call Google)');
    if (data.CREDENTIAL_ENCRYPTION_KEY === undefined) add('CREDENTIAL_ENCRYPTION_KEY', 'is required when GOOGLE_DRIVE_STORAGE_MODE=live (refresh tokens are stored encrypted)');
    if (!data.GOOGLE_DRIVE_COMPLIANCE_APPROVED) googleIssues.push('GOOGLE_DRIVE_COMPLIANCE_APPROVED is not true');
    if (!data.GOOGLE_DRIVE_APPROVAL_REFERENCE) googleIssues.push('GOOGLE_DRIVE_APPROVAL_REFERENCE is empty');
    if (!googleClientId && !googleIssues.some((i) => i.startsWith('GOOGLE_OAUTH_CLIENT_ID'))) googleIssues.push('GOOGLE_OAUTH_CLIENT_ID is not set');
    if (!googleClientSecret && !googleIssues.some((i) => i.startsWith('GOOGLE_OAUTH_CLIENT_SECRET'))) googleIssues.push('GOOGLE_OAUTH_CLIENT_SECRET is not set');
    if (!googleRedirect && !googleIssues.some((i) => i.startsWith('GOOGLE_DRIVE_OAUTH_REDIRECT_URI'))) googleIssues.push('GOOGLE_DRIVE_OAUTH_REDIRECT_URI is not set');
    if (data.GOOGLE_DRIVE_API_BASE_URL) warnings.push('GOOGLE_DRIVE_API_BASE_URL is ignored in live mode (the real Google endpoints are fixed); remove it.');
    if (googleIssues.length) warnings.push(`GOOGLE_DRIVE_STORAGE_MODE=live, but Google Drive stays unavailable (documents stay on this server) until fixed: ${googleIssues.join('; ')}.`);
  } else if (googleIssues.length) warnings.push(`Google Drive settings ignored: ${googleIssues.join('; ')}.`);
  if (driveMode === 'off' && data.GOOGLE_DRIVE_COMPLIANCE_APPROVED) warnings.push('GOOGLE_DRIVE_COMPLIANCE_APPROVED=true has no effect while GOOGLE_DRIVE_STORAGE_MODE=off.');

  // ---- Registration verification providers ----
  const gstProvider = data.GST_VERIFICATION_PROVIDER ?? (appEnv === 'production' ? 'disabled' : 'dev-accept');
  if (appEnv === 'production' && gstProvider === 'dev-accept') add('GST_VERIFICATION_PROVIDER', 'dev-accept is for development only and is refused when APP_ENV=production');
  const scanMode = data.MALWARE_SCAN_MODE ?? (appEnv === 'production' ? 'clamav' : 'dev_skip');
  if (appEnv === 'production' && scanMode === 'dev_skip') add('MALWARE_SCAN_MODE', 'dev_skip is for development only: production must scan customer uploads (clamav), or say MALWARE_SCAN_MODE=off on purpose');
  if (scanMode === 'off') warnings.push('MALWARE_SCAN_MODE=off: uploaded files are NOT checked for viruses (only file type and size). Install ClamAV and set MALWARE_SCAN_MODE=clamav when you can.');
  const pushTransport = data.PUSH_TRANSPORT ?? (appEnv === 'production' ? 'disabled' : 'outbox');
  if (appEnv === 'production' && pushTransport === 'outbox') add('PUSH_TRANSPORT', 'outbox is for development only and is refused when APP_ENV=production');

  // AI extraction. In tests the OpenAI address must be local, so no test can ever reach the real API.
  const aiEnabled = data.AI_EXTRACTION_ENABLED !== undefined ? data.AI_EXTRACTION_ENABLED === 'true' : appEnv !== 'production';
  const openaiBaseUrl = data.OPENAI_BASE_URL ?? (appEnv === 'test' ? 'http://127.0.0.1:9/v1' : 'https://api.openai.com/v1');
  try {
    const url = new URL(openaiBaseUrl);
    const local = LOCAL_HOSTS.has(url.hostname);
    if (appEnv === 'test' && !local) add('OPENAI_BASE_URL', 'must point to localhost when APP_ENV=test (tests never call the real OpenAI API)');
    else if (url.protocol !== 'https:' && !(local && appEnv !== 'production')) add('OPENAI_BASE_URL', 'must be https (http only for localhost outside production)');
  } catch {
    add('OPENAI_BASE_URL', 'must be a URL');
  }
  if (aiEnabled && !data.OPENAI_API_KEY) warnings.push('AI_EXTRACTION_ENABLED is on but OPENAI_API_KEY is not set: policy extraction will answer "not configured".');

  if (appEnv === 'production' && data.TENANT_HEADER_MODE !== 'require') warnings.push('TENANT_HEADER_MODE=warn lets requests without X-Tenant-Id through; switch back to require after the rollout.');

  // ---- Email (SMTP) ----
  // Missing SMTP never stops the server: emails are then recorded as FAILED (EMAIL_NOT_CONFIGURED)
  // and online registration answers "unavailable". Tests never use SMTP (in-memory capture).
  for (const old of ['EMAIL_TRANSPORT', 'EMAIL_FROM', 'SMTP_PASS'] as const) {
    if (input[old] !== undefined) warnings.push(`${old} is no longer read${old === 'SMTP_PASS' ? ': rename it to SMTP_PASSWORD' : old === 'EMAIL_FROM' ? ': use SMTP_FROM_NAME and SMTP_FROM_EMAIL' : ': email is always sent over SMTP'}.`);
  }
  if ((data.SMTP_USER === undefined) !== (data.SMTP_PASSWORD === undefined)) add(data.SMTP_USER === undefined ? 'SMTP_USER' : 'SMTP_PASSWORD', 'SMTP_USER and SMTP_PASSWORD must be set together');
  if (!data.SMTP_HOST && (data.SMTP_USER || data.SMTP_FROM_EMAIL)) add('SMTP_HOST', 'is required when SMTP_USER or SMTP_FROM_EMAIL is set');
  const smtpUserIsEmail = !!data.SMTP_USER && z.string().email().safeParse(data.SMTP_USER).success;
  const fromEmail = data.SMTP_FROM_EMAIL ?? (smtpUserIsEmail ? data.SMTP_USER : undefined);
  if (data.SMTP_HOST && !fromEmail) add('SMTP_FROM_EMAIL', 'is required (the sender address) when SMTP_USER is not an email address');
  const smtpSecure = data.SMTP_SECURE !== undefined ? data.SMTP_SECURE === 'true' : data.SMTP_PORT === 465;
  if (data.SMTP_HOST && /^smtp\.gmail\.com$/i.test(data.SMTP_HOST) && data.SMTP_PASSWORD && /\s/.test(data.SMTP_PASSWORD)) {
    warnings.push('SMTP_PASSWORD contains spaces: a Gmail App Password is the 16 letters without spaces.');
  }
  if (appEnv !== 'test' && !data.SMTP_HOST) warnings.push('SMTP is not configured (SMTP_HOST): no email can be sent and online registration is unavailable.');
  if (appEnv === 'production' && data.SMTP_HOST && !smtpSecure && data.SMTP_PORT !== 587) warnings.push('SMTP uses neither port 465 (TLS) nor 587 (STARTTLS); make sure the connection is encrypted.');
  const queueEnabled = data.EMAIL_QUEUE_ENABLED !== undefined ? data.EMAIL_QUEUE_ENABLED === 'true' : appEnv !== 'test';

  if (problems.length) return { ok: false, problems };

  return {
    ok: true,
    warnings,
    env: {
      ...data,
      APP_ENV: appEnv,
      PLATFORM_MONGODB_URI: data.PLATFORM_MONGODB_URI!,
      PLATFORM_DB_NAME: dbName,
      ATLAS_TENANT_ACCESS_CIDRS: cidrs,
      GST_VERIFICATION_PROVIDER: gstProvider,
      MALWARE_SCAN_MODE: scanMode,
      PUSH_TRANSPORT: pushTransport,
      AI_EXTRACTION_ENABLED: aiEnabled,
      OPENAI_BASE_URL: openaiBaseUrl.replace(/\/+$/, ''),
      SMTP_SECURE: smtpSecure,
      SMTP_FROM_EMAIL: fromEmail,
      EMAIL_QUEUE_ENABLED: queueEnabled,
      EMAIL_ASSET_BASE_URL: data.EMAIL_ASSET_BASE_URL?.replace(/\/+$/, ''),
      GOOGLE_OAUTH_CLIENT_ID: googleClientId,
      GOOGLE_OAUTH_CLIENT_SECRET: googleClientSecret,
      GOOGLE_DRIVE_OAUTH_REDIRECT_URI: googleRedirect,
      GOOGLE_DRIVE_APPROVAL_REFERENCE: data.GOOGLE_DRIVE_APPROVAL_REFERENCE || undefined,
    },
  };
};
