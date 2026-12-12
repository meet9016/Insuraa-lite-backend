/**
 * An in-process fake of Google OAuth and the Drive v3 endpoints Insuraa uses, served as a `fetch`
 * function (no network, no real Google). Default base URL http://127.0.0.1:9 (nothing listens there);
 * runMockGoogleDrive.ts serves the same fake over HTTP on localhost for development and E2E.
 * The consent screen (/o/oauth2/v2/auth) answers at once with a redirect carrying a one-time code
 * bound to the PKCE challenge, like Google after the user clicks Allow (or Cancel: `consent`).
 * Records every request; can inject failures, revoke tokens, corrupt uploads and fill the Drive.
 * Only made-up test data ever goes through it.
 */
import crypto from 'node:crypto';

export const MOCK_BASE = 'http://127.0.0.1:9';
export const MOCK_CLIENT_ID = 'insuraa-test.apps.googleusercontent.com';

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  bytes: Buffer;
  trashed: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  auth: string | null;
}

type Fault = { match: RegExp; status: number; body?: unknown; headers?: Record<string, string>; times: number; /** apply the effect, then fail (a lost answer) */ afterEffect?: boolean };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

export class MockGoogleDrive {
  /** Every fake made in this process (to check what a whole test run sent). */
  static readonly instances: MockGoogleDrive[] = [];
  constructor(readonly base = MOCK_BASE) {
    MockGoogleDrive.instances.push(this);
  }
  /** What the fake consent screen does: allow, or cancel (Google redirects with error=access_denied). */
  consent: 'allow' | 'deny' = 'allow';
  private codes = new Map<string, { challenge: string; redirectUri: string }>();
  readonly files = new Map<string, FakeFile>();
  readonly requests: RecordedRequest[] = [];
  private faults: Fault[] = [];
  private accessTokens = new Set<string>();
  private refreshTokens = new Set<string>();
  private sessions = new Map<string, { meta: Record<string, unknown> }>();
  private seq = 0;
  quota: { limit?: string; usage: string; usageInDrive: string } = { limit: String(15 * 1024 ** 3), usage: String(1024 ** 3), usageInDrive: String(512 * 1024 ** 2) };
  /** What the token endpoint answers for an authorization code. */
  grant = { scope: 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive.file', email: 'agency.owner@example.com', emailVerified: true, aud: MOCK_CLIENT_ID, sub: '109876543210', refresh: true };
  corruptNextUpload = false;
  lastTokenRequest: URLSearchParams | null = null;
  /** The change feed: one entry per change, in order; a page token is a position in it. */
  readonly changeLog: { fileId: string; removed: boolean }[] = [];
  /** Changes per page of the feed (small in tests, to exercise paging). */
  changesPageSize = 1000;

  private logChange(fileId: string, removed = false) {
    this.changeLog.push({ fileId, removed });
  }
  /** As if someone moved the file to the trash in Drive (outside Insuraa). */
  trashExternally(fileId: string) {
    this.files.get(fileId)!.trashed = true;
    this.logChange(fileId);
  }
  /** As if someone restored it from the trash. */
  untrashExternally(fileId: string) {
    this.files.get(fileId)!.trashed = false;
    this.logChange(fileId);
  }
  /** As if someone deleted it for good (emptied the trash). */
  deleteExternally(fileId: string) {
    this.files.delete(fileId);
    this.logChange(fileId, true);
  }
  /** As if someone replaced its content (a new version) in Drive. */
  changeContentExternally(fileId: string, bytes: Buffer) {
    this.files.get(fileId)!.bytes = bytes;
    this.logChange(fileId);
  }

  /** A refresh token the fake accepts (as if an account were connected). */
  issueRefreshToken(): string {
    const t = `1//test-refresh-${crypto.randomBytes(12).toString('hex')}`;
    this.refreshTokens.add(t);
    return t;
  }
  revokeAll() {
    this.refreshTokens.clear();
    this.accessTokens.clear();
  }
  expireAccessTokens() {
    this.accessTokens.clear();
  }
  fail(match: RegExp, status: number, opts: { body?: unknown; headers?: Record<string, string>; times?: number; afterEffect?: boolean } = {}) {
    this.faults.push({ match, status, body: opts.body ?? { error: { code: status, message: 'injected', errors: [{ reason: status === 429 ? 'rateLimitExceeded' : 'backendError' }] } }, headers: opts.headers, times: opts.times ?? 1, afterEffect: opts.afterEffect });
  }
  /** Removes every injected failure that has not happened yet. */
  clearFaults() {
    this.faults = [];
  }
  folders() {
    return [...this.files.values()].filter((f) => f.mimeType === 'application/vnd.google-apps.folder');
  }

  private newId() {
    return `drv${(++this.seq).toString().padStart(6, '0')}${crypto.randomBytes(6).toString('hex')}`;
  }

  private fileMeta(f: FakeFile) {
    return { id: f.id, mimeType: f.mimeType, parents: f.parents, appProperties: f.appProperties, trashed: f.trashed, size: String(f.bytes.length), md5Checksum: crypto.createHash('md5').update(f.bytes).digest('hex') };
  }

  private create(meta: Record<string, unknown>, bytes: Buffer): Response {
    const id = String(meta.id ?? this.newId());
    if (this.files.has(id)) return json(409, { error: { code: 409, message: 'A file already exists with the provided ID.', errors: [{ reason: 'duplicate' }] } });
    const stored = this.corruptNextUpload ? Buffer.concat([bytes, Buffer.from('x')]) : bytes;
    this.corruptNextUpload = false;
    const f: FakeFile = { id, name: String(meta.name), mimeType: String(meta.mimeType ?? 'application/octet-stream'), parents: (meta.parents as string[]) ?? ['root'], appProperties: (meta.appProperties as Record<string, string>) ?? {}, bytes: stored, trashed: false };
    this.files.set(id, f);
    this.logChange(id);
    return json(200, this.fileMeta(f));
  }

  private static bodyBuffer(body: RequestInit['body']): Buffer {
    if (body === undefined || body === null) return Buffer.alloc(0);
    if (typeof body === 'string') return Buffer.from(body);
    if (body instanceof URLSearchParams) return Buffer.from(body.toString());
    if (Buffer.isBuffer(body)) return body;
    if (body instanceof Uint8Array) return Buffer.from(body);
    throw new Error('mock: unsupported body type');
  }

  private static multipart(body: Buffer, contentType: string): { meta: Record<string, unknown>; bytes: Buffer } {
    const boundary = /boundary=([^;]+)/.exec(contentType)![1];
    const sep = Buffer.from(`--${boundary}`);
    const parts: Buffer[] = [];
    let i = body.indexOf(sep);
    while (i >= 0) {
      const next = body.indexOf(sep, i + sep.length);
      if (next < 0) break;
      parts.push(body.subarray(i + sep.length + 2, next - 2));
      i = next;
    }
    const split = (p: Buffer) => p.subarray(p.indexOf('\r\n\r\n') + 4);
    return { meta: JSON.parse(split(parts[0]).toString('utf8')), bytes: split(parts[1]) };
  }

  /** The fetch function to give the scaffold. */
  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const auth = headers.get('authorization');
    this.requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth });
    if (url.origin !== new URL(this.base).origin) throw new Error(`mock: unexpected host ${url.origin}`);

    const fault = this.faults.find((f) => f.times > 0 && f.match.test(`${method} ${url.pathname}`));
    const fail = () => {
      fault!.times--;
      return json(fault!.status, fault!.body, fault!.headers);
    };
    if (fault && !fault.afterEffect) return fail();

    const res = await this.route(method, url, headers, MockGoogleDrive.bodyBuffer(init.body), auth);
    return fault?.afterEffect ? fail() : res;
  };

  private async route(method: string, url: URL, headers: Headers, body: Buffer, auth: string | null): Promise<Response> {
    const p = url.pathname;
    if (method === 'GET' && p === '/o/oauth2/v2/auth') {
      const q = url.searchParams;
      const back = new URL(q.get('redirect_uri') ?? '');
      if (q.get('client_id') !== MOCK_CLIENT_ID || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return json(400, { error: 'invalid_request' });
      if (this.consent === 'deny') back.searchParams.set('error', 'access_denied');
      else {
        const code = `4/mock-${crypto.randomBytes(16).toString('hex')}`;
        this.codes.set(code, { challenge: q.get('code_challenge')!, redirectUri: q.get('redirect_uri')! });
        back.searchParams.set('code', code);
        back.searchParams.set('scope', this.grant.scope);
      }
      back.searchParams.set('state', q.get('state') ?? '');
      return new Response(null, { status: 302, headers: { Location: back.toString() } });
    }
    if (method === 'POST' && p === '/token') {
      const form = new URLSearchParams(body.toString());
      this.lastTokenRequest = form;
      if (form.get('grant_type') === 'authorization_code') {
        if (!form.get('code_verifier') || form.get('client_id') !== MOCK_CLIENT_ID) return json(400, { error: 'invalid_request' });
        const code = form.get('code') ?? '';
        const issued = this.codes.get(code);
        if (code.startsWith('4/mock-')) {
          // A code from the consent screen: once, for the same redirect URI and PKCE verifier (S256).
          this.codes.delete(code);
          const challenge = crypto.createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
          if (!issued || issued.challenge !== challenge || issued.redirectUri !== form.get('redirect_uri')) return json(400, { error: 'invalid_grant' });
        }
        const now = Math.floor(Date.now() / 1000);
        const id_token = `${b64url({ alg: 'RS256' })}.${b64url({ iss: 'https://accounts.google.com', aud: this.grant.aud, sub: this.grant.sub, email: this.grant.email, email_verified: this.grant.emailVerified, iat: now, exp: now + 3600 })}.sig`;
        const access = `ya29.test-${crypto.randomBytes(12).toString('hex')}`;
        this.accessTokens.add(access);
        return json(200, { access_token: access, expires_in: 3599, scope: this.grant.scope, token_type: 'Bearer', id_token, ...(this.grant.refresh ? { refresh_token: this.issueRefreshToken() } : {}) });
      }
      if (form.get('grant_type') === 'refresh_token') {
        if (!this.refreshTokens.has(form.get('refresh_token') ?? '')) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        const access = `ya29.test-${crypto.randomBytes(12).toString('hex')}`;
        this.accessTokens.add(access);
        return json(200, { access_token: access, expires_in: 3599, token_type: 'Bearer' });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (method === 'POST' && p === '/revoke') {
      this.refreshTokens.delete(new URLSearchParams(body.toString()).get('token') ?? '');
      return new Response(null, { status: 200 });
    }

    // Everything below needs a valid access token.
    if (!auth?.startsWith('Bearer ') || !this.accessTokens.has(auth.slice(7))) return json(401, { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } });

    if (method === 'GET' && p === '/drive/v3/files/generateIds') return json(200, { kind: 'drive#generatedIds', space: 'drive', ids: [this.newId()] });
    if (method === 'POST' && p === '/drive/v3/files') return this.create(JSON.parse(body.toString('utf8')), Buffer.alloc(0));
    if (method === 'POST' && p === '/upload/drive/v3/files' && url.searchParams.get('uploadType') === 'multipart') {
      const { meta, bytes } = MockGoogleDrive.multipart(body, headers.get('content-type') ?? '');
      return this.create(meta, bytes);
    }
    if (method === 'POST' && p === '/upload/drive/v3/files' && url.searchParams.get('uploadType') === 'resumable') {
      const meta = JSON.parse(body.toString('utf8'));
      if (meta.id && this.files.has(String(meta.id))) return json(409, { error: { code: 409, errors: [{ reason: 'duplicate' }] } });
      const sid = crypto.randomBytes(8).toString('hex');
      this.sessions.set(sid, { meta });
      return new Response(null, { status: 200, headers: { Location: `${this.base}/upload/session/${sid}` } });
    }
    const session = /^\/upload\/session\/([a-f0-9]+)$/.exec(p);
    if (method === 'PUT' && session) {
      const s = this.sessions.get(session[1]);
      if (!s) return json(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } });
      return this.create(s.meta, body);
    }
    if (method === 'GET' && p === '/drive/v3/about') return json(200, { storageQuota: this.quota, user: { emailAddress: this.grant.email } });
    if (method === 'GET' && p === '/drive/v3/changes/startPageToken') return json(200, { startPageToken: String(this.changeLog.length) });
    if (method === 'GET' && p === '/drive/v3/changes') {
      const from = Number(url.searchParams.get('pageToken'));
      if (!Number.isInteger(from) || from < 0 || from > this.changeLog.length) return json(400, { error: { code: 400, message: 'Invalid page token', errors: [{ reason: 'invalid' }] } });
      const slice = this.changeLog.slice(from, from + this.changesPageSize);
      const to = from + slice.length;
      const changes = slice.map((c) => {
        const f = this.files.get(c.fileId);
        return c.removed || !f ? { fileId: c.fileId, removed: true } : { fileId: c.fileId, removed: false, file: { id: f.id, trashed: f.trashed, md5Checksum: this.fileMeta(f).md5Checksum, appProperties: f.appProperties } };
      });
      return json(200, to < this.changeLog.length ? { changes, nextPageToken: String(to) } : { changes, newStartPageToken: String(to) });
    }
    const file = /^\/drive\/v3\/files\/([A-Za-z0-9_-]+)$/.exec(p);
    if (file) {
      const f = this.files.get(file[1]);
      if (!f) return json(404, { error: { code: 404, message: 'File not found', errors: [{ reason: 'notFound' }] } });
      if (method === 'GET' && url.searchParams.get('alt') === 'media') {
        // Like Google: one byte range (Range: bytes=a-b) is answered with 206 and only those bytes.
        const r = /^bytes=(\d+)-(\d*)$/.exec(headers.get('range') ?? '');
        if (r && Number(r[1]) < f.bytes.length) {
          const start = Number(r[1]);
          const end = Math.min(r[2] ? Number(r[2]) : f.bytes.length - 1, f.bytes.length - 1);
          return new Response(new Uint8Array(f.bytes.subarray(start, end + 1)), { status: 206, headers: { 'Content-Type': f.mimeType, 'Content-Range': `bytes ${start}-${end}/${f.bytes.length}`, 'Content-Length': String(end - start + 1) } });
        }
        return new Response(new Uint8Array(f.bytes), { status: 200, headers: { 'Content-Type': f.mimeType, 'Content-Length': String(f.bytes.length) } });
      }
      if (method === 'GET') return json(200, this.fileMeta(f));
      if (method === 'PATCH') {
        const patch = JSON.parse(body.toString('utf8'));
        if (patch.trashed === true) {
          f.trashed = true;
          this.logChange(f.id);
        }
        return json(200, { id: f.id });
      }
    }
    return json(404, { error: { code: 404, message: `mock: no route ${method} ${p}` } });
  }
}
