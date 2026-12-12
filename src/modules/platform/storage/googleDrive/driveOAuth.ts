/**
 * Google OAuth for connecting a tenant's Google account (server-side building blocks; the routes are
 * in ../storage.routes.ts, the database state store in ../oauthStateStore.ts). Every call goes
 * through the compliance gate: nothing reaches Google while the gate is closed.
 *
 * Flow (authorization code + PKCE S256, server-side only):
 * 1. A tenant admin (future permission storage.manage) asks to connect. startConnect() makes a random
 *    state (32 bytes) and PKCE verifier, stores only the state's SHA-256 with the tenant, the admin and
 *    a 10-minute expiry, and returns Google's consent URL. Scopes: openid email drive.file. Never the
 *    restricted drive / drive.readonly scopes.
 * 2. Google redirects to the fixed callback on the API domain. finishConnect() consumes the state
 *    ONCE (single use, expiry, tenant and admin come from the stored record, never from the
 *    request), checks the browser cookie set at step 1 (the person who started the connection is the
 *    one finishing it: a consent link sent to someone else cannot attach their Google account to
 *    another agency), exchanges the code with the verifier, checks the ID token claims (issuer, audience,
 *    expiry, verified email) and that drive.file was granted (users can untick it), and returns the
 *    refresh token to the caller, which encrypts it at once (driveTokens.ts).
 * 3. Access tokens live in memory only (TokenSource), refreshed with the refresh token; Google's
 *    invalid_grant means the access was revoked: DRIVE_ACCESS_REVOKED (account needs reconnecting).
 * Tokens, codes and verifiers never appear in errors, logs, audit entries or responses.
 */
import crypto from 'node:crypto';
import { DriveError } from './driveErrors.js';
import { DriveGate } from './driveGate.js';
import { gatedFetch } from './driveHttp.js';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const OAUTH_SCOPES = ['openid', 'email', DRIVE_FILE_SCOPE] as const;
/** Scopes Insuraa must never request or accept: restricted and unnecessary. */
const FORBIDDEN_SCOPES = ['https://www.googleapis.com/auth/drive', 'https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.metadata', 'https://www.googleapis.com/auth/drive.metadata.readonly'];
export const STATE_TTL_MS = 10 * 60 * 1000;
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

const b64url = (buf: Buffer) => buf.toString('base64url');
export const sha256Hex = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** PKCE: verifier of 43 characters (32 random bytes), challenge = BASE64URL(SHA256(verifier)). */
export const pkcePair = () => {
  const verifier = b64url(crypto.randomBytes(32));
  return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) };
};

// ---------- state ----------

export interface OAuthStateRecord {
  stateHash: string;
  tenantId: string;
  userId: string;
  codeVerifier: string;
  expiresAt: Date;
  /** SHA-256 of the random value kept in the starting browser's cookie. */
  browserHash?: string | null;
}

/**
 * Where pending states are kept. The database version (platform collection `oauthstates`, TTL index
 * on expiresAt) must delete the record atomically on take() (findOneAndDelete) and store the
 * verifier encrypted; MemoryOAuthStateStore is for tests.
 */
export interface OAuthStateStore {
  save(record: OAuthStateRecord): Promise<void>;
  /** Removes and returns the record (single use), or null. */
  take(stateHash: string): Promise<OAuthStateRecord | null>;
}

export class MemoryOAuthStateStore implements OAuthStateStore {
  private readonly rows = new Map<string, OAuthStateRecord>();
  async save(record: OAuthStateRecord) {
    this.rows.set(record.stateHash, { ...record });
  }
  async take(stateHash: string) {
    const r = this.rows.get(stateHash) ?? null;
    this.rows.delete(stateHash);
    return r;
  }
  get size() {
    return this.rows.size;
  }
}

const ID = /^[a-f0-9]{24}$/;

/** Step 1: the consent URL for one tenant admin. */
export const startConnect = async (deps: { gate: DriveGate; client: OAuthClientConfig; states: OAuthStateStore; now?: () => number }, who: { tenantId: string; userId: string; loginHint?: string }) => {
  deps.gate.assertCallsAllowed();
  if (!ID.test(who.tenantId) || !ID.test(who.userId)) throw new DriveError('DRIVE_BAD_REQUEST', 'Invalid tenant or user.');
  const state = b64url(crypto.randomBytes(32));
  const browser = b64url(crypto.randomBytes(32));
  const { verifier, challenge } = pkcePair();
  const now = deps.now?.() ?? Date.now();
  await deps.states.save({ stateHash: sha256Hex(state), tenantId: who.tenantId, userId: who.userId, codeVerifier: verifier, expiresAt: new Date(now + STATE_TTL_MS), browserHash: sha256Hex(browser) });
  const url = new URL(deps.gate.endpoints().authorize);
  url.search = new URLSearchParams({
    client_id: deps.client.clientId,
    redirect_uri: deps.client.redirectUri,
    response_type: 'code',
    scope: OAUTH_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent select_account',
    include_granted_scopes: 'false',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(who.loginHint ? { login_hint: who.loginHint } : {}),
  }).toString();
  // `browser` goes into an httpOnly cookie on the callback path (storage.routes.ts), never to Google.
  return { url: url.toString(), expiresAt: new Date(now + STATE_TTL_MS), browser };
};

const sameHash = (value: string, hash: string) => {
  const a = Buffer.from(sha256Hex(value), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * Single use, unexpired, finished in the browser that started it; tenant and admin come from the
 * stored record. The state is consumed even when the browser check fails (a leaked link is spent).
 */
export const consumeState = async (states: OAuthStateStore, state: unknown, now = Date.now(), browser?: unknown): Promise<OAuthStateRecord> => {
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new DriveError('DRIVE_OAUTH_STATE_INVALID', 'The connection link is invalid or was already used. Start again.');
  const record = await states.take(sha256Hex(state));
  if (!record) throw new DriveError('DRIVE_OAUTH_STATE_INVALID', 'The connection link is invalid or was already used. Start again.');
  if (record.expiresAt.getTime() <= now) throw new DriveError('DRIVE_OAUTH_STATE_INVALID', 'The connection link expired. Start again.');
  if (record.browserHash && (typeof browser !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(browser) || !sameHash(browser, record.browserHash)))
    throw new DriveError('DRIVE_OAUTH_STATE_INVALID', 'Finish connecting in the same browser where you started. Start again.');
  return record;
};

/** The claims of an ID token received directly from Google's token endpoint over TLS (OIDC Core 3.1.3.7). */
export const checkIdToken = (idToken: unknown, clientId: string, now = Date.now()) => {
  if (typeof idToken !== 'string' || idToken.split('.').length !== 3) throw new DriveError('DRIVE_OAUTH_FAILED', 'Google did not return a valid identity.');
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    throw new DriveError('DRIVE_OAUTH_FAILED', 'Google did not return a valid identity.');
  }
  const aud = claims.aud;
  if (!GOOGLE_ISSUERS.has(String(claims.iss))) throw new DriveError('DRIVE_OAUTH_FAILED', 'The identity was not issued by Google.');
  if (aud !== clientId && !(Array.isArray(aud) && aud.includes(clientId))) throw new DriveError('DRIVE_OAUTH_FAILED', 'The identity was issued for another application.');
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) throw new DriveError('DRIVE_OAUTH_FAILED', 'The identity has expired. Start again.');
  if (typeof claims.sub !== 'string' || !claims.sub) throw new DriveError('DRIVE_OAUTH_FAILED', 'Google did not return an account id.');
  if (claims.email_verified !== true || typeof claims.email !== 'string') throw new DriveError('DRIVE_OAUTH_FAILED', 'The Google account email is not verified.');
  return { googleUserId: claims.sub, email: claims.email.toLowerCase() };
};

/** Granted scopes must include drive.file and nothing restricted. */
export const checkGrantedScopes = (scope: unknown) => {
  const granted = typeof scope === 'string' ? scope.split(/\s+/).filter(Boolean) : [];
  if (granted.some((s) => FORBIDDEN_SCOPES.includes(s))) throw new DriveError('DRIVE_OAUTH_FAILED', 'Google granted broader Drive access than Insuraa asks for; the connection was refused.');
  if (!granted.includes(DRIVE_FILE_SCOPE)) throw new DriveError('DRIVE_OAUTH_FAILED', 'Allow Insuraa to "see, edit, create and delete only the specific Google Drive files you use with this app" to connect.');
};

interface HttpDeps {
  gate: DriveGate;
  client: OAuthClientConfig;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}
const http = (d: HttpDeps) => ({ gate: d.gate, fetchImpl: d.fetchImpl ?? fetch, timeoutMs: d.timeoutMs ?? 20_000 });
const form = (fields: Record<string, string>): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(fields) });

/** Step 2: state → code exchange → checked identity and refresh token (to be encrypted by the caller at once). */
export const finishConnect = async (deps: HttpDeps & { states: OAuthStateStore; now?: () => number }, query: { state?: unknown; code?: unknown; error?: unknown }, browser?: unknown) => {
  const now = deps.now?.() ?? Date.now();
  const record = await consumeState(deps.states, query.state, now, browser);
  if (query.error) throw new DriveError('DRIVE_OAUTH_FAILED', 'The Google account was not connected (permission not given).');
  if (typeof query.code !== 'string' || query.code.length < 10 || query.code.length > 2048) throw new DriveError('DRIVE_OAUTH_FAILED', 'Google did not return an authorization code.');
  const res = await gatedFetch(http(deps), deps.gate.endpoints().token, form({ grant_type: 'authorization_code', code: query.code, client_id: deps.client.clientId, client_secret: deps.client.clientSecret, redirect_uri: deps.client.redirectUri, code_verifier: record.codeVerifier }));
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body) throw new DriveError('DRIVE_OAUTH_FAILED', 'Google did not complete the connection. Start again.', { status: res.status });
  checkGrantedScopes(body.scope);
  const identity = checkIdToken(body.id_token, deps.client.clientId, now);
  if (typeof body.refresh_token !== 'string' || !body.refresh_token) throw new DriveError('DRIVE_OAUTH_FAILED', 'Google did not grant offline access. Start again.');
  return { tenantId: record.tenantId, connectedBy: record.userId, ...identity, refreshToken: body.refresh_token };
};

/** An access token from a refresh token. invalid_grant: the user or an admin revoked access. */
export const refreshAccessToken = async (deps: HttpDeps, refreshToken: string): Promise<{ accessToken: string; expiresInSec: number }> => {
  const res = await gatedFetch(http(deps), deps.gate.endpoints().token, form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: deps.client.clientId, client_secret: deps.client.clientSecret }));
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 400 && body?.error === 'invalid_grant') throw new DriveError('DRIVE_ACCESS_REVOKED', 'Access to the Google account was revoked. An admin must reconnect it.', { status: 400 });
  if (res.status === 429 || res.status >= 500) throw new DriveError('DRIVE_UNAVAILABLE', 'Google sign-in is temporarily unavailable.', { status: res.status, retryable: true });
  if (!res.ok || typeof body?.access_token !== 'string') throw new DriveError('DRIVE_OAUTH_FAILED', 'Google did not renew access.', { status: res.status });
  return { accessToken: body.access_token, expiresInSec: typeof body.expires_in === 'number' ? body.expires_in : 3600 };
};

/** Disconnect: revoke at Google (best effort; the caller deletes the stored credential either way). */
export const revokeToken = async (deps: HttpDeps, token: string): Promise<boolean> => {
  const res = await gatedFetch(http(deps), deps.gate.endpoints().revoke, form({ token }));
  return res.ok;
};

/** Access tokens in memory only; refreshed a minute before expiry or when Google answers 401. */
export interface TokenSource {
  get(force?: boolean): Promise<string>;
}

export class RefreshingTokenSource implements TokenSource {
  private cached: { value: string; until: number } | null = null;
  /** The refresh in progress: requests arriving meanwhile share it (one call to Google, not one each). */
  private refreshing: Promise<string> | null = null;
  constructor(private readonly deps: HttpDeps & { loadRefreshToken: () => Promise<string>; now?: () => number }) {}
  async get(force = false): Promise<string> {
    const now = this.deps.now?.() ?? Date.now();
    if (!force && this.cached && this.cached.until > now) return this.cached.value;
    // A forced refresh (after a 401) also joins one already running: that token is newer than the one refused.
    if (this.refreshing) return this.refreshing;
    const run = (async () => {
      const t = await refreshAccessToken(this.deps, await this.deps.loadRefreshToken());
      this.cached = { value: t.accessToken, until: now + Math.max(0, t.expiresInSec - 60) * 1000 };
      return t.accessToken;
    })();
    this.refreshing = run;
    try {
      return await run;
    } finally {
      if (this.refreshing === run) this.refreshing = null;
    }
  }
}
