/**
 * Google Drive v3 client for ONE connected account (scope drive.file: only files and folders
 * Insuraa created). Every request goes through gatedFetch (compliance gate, fixed endpoints, no
 * sharing). Used by the Drive provider (driveProvider.ts) for the background copy of new uploads.
 *
 * Methods: generateId, createFolder, upload, metadata, media (download, optionally a byte range),
 * trash, about, and the change feed (changesStartToken, changes), which under drive.file only reports
 * files Insuraa created. There is deliberately no method for permissions, sharing links, copying,
 * listing a user's Drive or permanent deletion.
 * Batch requests (/batch/drive/v3) are deliberately not used: a batch body carries many requests in
 * one, and every request must pass the sharing check in driveHttp.ts on its own.
 *
 * Reliability:
 * - Retries (default 4 after the first try) on network errors, timeouts, 408, 429, 5xx and Drive rate
 *   limits, with exponential backoff and full jitter (or Google's Retry-After).
 * - 401: the access token is refreshed once and the call repeated.
 * - Creates use an id from files.generateIds, so a retry after a lost answer cannot make a second
 *   copy: Google answers 409 and the existing file is checked instead.
 * - Uploads are verified: Google's md5Checksum and size must equal ours, otherwise the new file is
 *   moved to the Drive trash and DRIVE_CHECKSUM_MISMATCH is raised.
 * - Uploads of up to 5 MB are multipart, larger ones resumable (one PUT of the whole file; the
 *   upload size limit is CUSTOMER_UPLOAD_MAX_MB, at most 50 MB).
 */
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { backoffMs, classifyDriveResponse, DriveError } from './driveErrors.js';
import { DriveGate } from './driveGate.js';
import { gatedFetch } from './driveHttp.js';
import { TokenSource } from './driveOAuth.js';

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const MULTIPART_LIMIT = 5 * 1024 * 1024;
const FILE_FIELDS = 'id,md5Checksum,size,trashed,appProperties,parents,mimeType';
/** What opening a stored document needs to check (driveProvider.ts open): nothing more. */
export const VERIFY_FIELDS = 'id,md5Checksum,trashed,appProperties';
const CHANGE_FIELDS = 'nextPageToken,newStartPageToken,changes(fileId,removed,file(id,trashed,md5Checksum,appProperties))';
const PAGE_TOKEN = /^[A-Za-z0-9_-]{1,200}$/;
const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;

export interface DriveClientOptions {
  gate: DriveGate;
  tokens: TokenSource;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onEvent?: (e: { kind: 'retry' | 'token_refresh'; code?: string; attempt?: number }) => void;
}

export interface DriveFileMeta {
  id: string;
  md5Checksum?: string;
  size?: string;
  trashed?: boolean;
  appProperties?: Record<string, string>;
  parents?: string[];
  mimeType?: string;
}

/** One inclusive byte range of a file (HTTP Range: bytes=start-end). */
export interface ByteRange {
  start: number;
  end: number;
}

export interface DriveMedia {
  stream: Readable;
  /** 206 when Google sent only the requested range, 200 for the whole file. */
  status: 200 | 206;
  /** Content-Length of what Google sends, when it said. */
  length: number | null;
}

export interface DriveChange {
  fileId: string;
  removed: boolean;
  file?: { id?: string; trashed?: boolean; md5Checksum?: string; appProperties?: Record<string, string> };
}

/** Private app properties Insuraa puts on everything it creates (visible only to Insuraa). */
export type AppProperties = Record<string, string>;

const assertId = (id: string) => {
  if (!DRIVE_ID.test(id)) throw new DriveError('DRIVE_BAD_REQUEST', 'Invalid Drive id.');
};

export class DriveClient {
  private readonly o: Required<Omit<DriveClientOptions, 'onEvent' | 'fetchImpl'>> & Pick<DriveClientOptions, 'onEvent'> & { fetchImpl: typeof fetch };
  constructor(opts: DriveClientOptions) {
    this.o = {
      gate: opts.gate,
      tokens: opts.tokens,
      fetchImpl: opts.fetchImpl ?? fetch,
      timeoutMs: opts.timeoutMs ?? 60_000,
      maxRetries: opts.maxRetries ?? 4,
      retryBaseMs: opts.retryBaseMs ?? 1000,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      random: opts.random ?? Math.random,
      onEvent: opts.onEvent,
    };
  }

  private url(path: string, query: Record<string, string> = {}) {
    const u = new URL(`${this.o.gate.endpoints().api}${path}`);
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    return u.toString();
  }

  /**
   * One call with token, retries and error mapping. `build` makes a fresh request for every attempt
   * (bodies are not reusable). `accept` lets a caller treat a status (e.g. 409 on a retried create) as an answer.
   */
  private async call(build: () => { url: string; init: RequestInit; metadataJson?: string }, accept: (status: number) => boolean = () => false): Promise<Response> {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const token = await this.o.tokens.get();
        const { url, init, metadataJson } = build();
        const res = await gatedFetch(this.o, url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` } }, metadataJson);
        if (res.ok || accept(res.status)) return res;
        const body = await res.json().catch(() => null);
        const err = classifyDriveResponse(res.status, body, res.headers.get('retry-after'));
        if (res.status === 401 && !refreshed) {
          refreshed = true;
          this.o.onEvent?.({ kind: 'token_refresh' });
          await this.o.tokens.get(true);
          attempt--; // a token refresh is not a retry
          continue;
        }
        throw err;
      } catch (error) {
        const e = error instanceof DriveError ? error : new DriveError('DRIVE_NETWORK', 'Could not reach Google.', { retryable: true });
        if (!e.retryable || attempt >= this.o.maxRetries) throw e;
        this.o.onEvent?.({ kind: 'retry', code: e.code, attempt: attempt + 1 });
        await this.o.sleep(backoffMs(attempt, this.o.retryBaseMs, 32_000, this.o.random, e.retryAfterMs));
      }
    }
  }

  private async json<T>(res: Response): Promise<T> {
    const body = await res.json().catch(() => null);
    if (!body || typeof body !== 'object') throw new DriveError('DRIVE_INVALID_RESPONSE', 'Unexpected answer from Google Drive.');
    return body as T;
  }

  /** A Drive file id reserved for the next create (makes creates idempotent). */
  async generateId(): Promise<string> {
    const res = await this.call(() => ({ url: this.url('/drive/v3/files/generateIds', { count: '1', space: 'drive', type: 'files' }), init: { method: 'GET' } }));
    const id = (await this.json<{ ids?: string[] }>(res)).ids?.[0];
    if (!id || !DRIVE_ID.test(id)) throw new DriveError('DRIVE_INVALID_RESPONSE', 'Google Drive did not reserve a file id.');
    return id;
  }

  async metadata(fileId: string, fields: string = FILE_FIELDS): Promise<DriveFileMeta> {
    assertId(fileId);
    const res = await this.call(() => ({ url: this.url(`/drive/v3/files/${fileId}`, { fields }), init: { method: 'GET' } }));
    return this.json<DriveFileMeta>(res);
  }

  /** A folder (private; parent null = My Drive root). Idempotent through the reserved id. */
  async createFolder(name: string, parentId: string | null, appProperties: AppProperties): Promise<string> {
    if (parentId) assertId(parentId);
    const id = await this.generateId();
    const meta = JSON.stringify({ id, name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}), appProperties });
    const res = await this.call(
      () => ({ url: this.url('/drive/v3/files', { fields: 'id' }), init: { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: meta } }),
      (s) => s === 409
    );
    if (res.status === 409) {
      const existing = await this.metadata(id);
      if (existing.mimeType !== FOLDER_MIME) throw new DriveError('DRIVE_INVALID_RESPONSE', 'The reserved id belongs to something else.');
    }
    return id;
  }

  /**
   * Uploads bytes as a new private file and verifies the checksum. Returns the id and Google's md5.
   * `id`: a reserved id (generateId) the caller kept, so that an upload repeated after a crash finds
   * the file made by the first attempt (409) instead of making a second one.
   */
  async upload(input: { name: string; mimeType: string; parentId: string; appProperties: AppProperties; bytes: Buffer; id?: string }): Promise<{ id: string; md5: string }> {
    assertId(input.parentId);
    if (input.id) assertId(input.id);
    const md5 = crypto.createHash('md5').update(input.bytes).digest('hex');
    const id = input.id ?? (await this.generateId());
    const metadataJson = JSON.stringify({ id, name: input.name, mimeType: input.mimeType, parents: [input.parentId], appProperties: input.appProperties });
    let meta: DriveFileMeta;
    if (input.bytes.length <= MULTIPART_LIMIT) {
      const boundary = `insuraa-${crypto.randomBytes(12).toString('hex')}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataJson}\r\n--${boundary}\r\nContent-Type: ${input.mimeType}\r\n\r\n`),
        input.bytes,
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      const res = await this.call(
        () => ({ url: this.url('/upload/drive/v3/files', { uploadType: 'multipart', fields: FILE_FIELDS }), init: { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body }, metadataJson }),
        (s) => s === 409
      );
      meta = res.status === 409 ? await this.metadata(id) : await this.json<DriveFileMeta>(res);
    } else {
      meta = await this.resumable(id, metadataJson, input.mimeType, input.bytes);
    }
    if (meta.id !== id || meta.md5Checksum !== md5 || Number(meta.size) !== input.bytes.length) {
      await this.trash(id).catch(() => undefined);
      throw new DriveError('DRIVE_CHECKSUM_MISMATCH', 'The file in Google Drive does not match what was uploaded; it was moved to the Drive trash.');
    }
    return { id, md5 };
  }

  private async resumable(id: string, metadataJson: string, mimeType: string, bytes: Buffer): Promise<DriveFileMeta> {
    const init = await this.call(
      () => ({ url: this.url('/upload/drive/v3/files', { uploadType: 'resumable', fields: FILE_FIELDS }), init: { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(bytes.length) }, body: metadataJson }, metadataJson }),
      (s) => s === 409
    );
    if (init.status === 409) return this.metadata(id);
    const session = init.headers.get('location');
    if (!session) throw new DriveError('DRIVE_INVALID_RESPONSE', 'Google Drive did not start the upload.');
    this.o.gate.assertUrl(session);
    const res = await this.call(() => ({ url: session, init: { method: 'PUT', headers: { 'Content-Type': mimeType, 'Content-Length': String(bytes.length) }, body: bytes } }), (s) => s === 409);
    return res.status === 409 ? this.metadata(id) : this.json<DriveFileMeta>(res);
  }

  /** The file's bytes as a stream (alt=media), for the backend to pass on to the user. */
  async download(fileId: string): Promise<Readable> {
    return (await this.media(fileId)).stream;
  }

  /**
   * The file's bytes (alt=media), streamed as Google sends them (never buffered here). With a range,
   * Google answers 206 with only those bytes; a 200 means it sent the whole file instead.
   */
  async media(fileId: string, range?: ByteRange | null): Promise<DriveMedia> {
    assertId(fileId);
    if (range && !(Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.start >= 0 && range.end >= range.start)) throw new DriveError('DRIVE_BAD_REQUEST', 'Invalid byte range.');
    const headers: Record<string, string> = range ? { Range: `bytes=${range.start}-${range.end}` } : {};
    const res = await this.call(() => ({ url: this.url(`/drive/v3/files/${fileId}`, { alt: 'media' }), init: { method: 'GET', headers } }));
    if (!res.body) throw new DriveError('DRIVE_INVALID_RESPONSE', 'Google Drive returned no content.');
    const length = Number(res.headers.get('content-length'));
    return { stream: Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), status: res.status === 206 ? 206 : 200, length: Number.isSafeInteger(length) && length >= 0 && res.headers.has('content-length') ? length : null };
  }

  /** Where the change feed starts now (stored per account; changes() reads from there). */
  async changesStartToken(): Promise<string> {
    const res = await this.call(() => ({ url: this.url('/drive/v3/changes/startPageToken', { fields: 'startPageToken' }), init: { method: 'GET' } }));
    const token = (await this.json<{ startPageToken?: string }>(res)).startPageToken;
    if (!token || !PAGE_TOKEN.test(token)) throw new DriveError('DRIVE_INVALID_RESPONSE', 'Google Drive did not give a change token.');
    return token;
  }

  /**
   * One page of changes since `pageToken`: only files Insuraa created (drive.file). `next` continues
   * this read; `newStart` (on the last page) is where the next read starts.
   */
  async changes(pageToken: string): Promise<{ changes: DriveChange[]; next: string | null; newStart: string | null }> {
    if (!PAGE_TOKEN.test(pageToken)) throw new DriveError('DRIVE_BAD_REQUEST', 'Invalid change token.');
    const res = await this.call(() => ({ url: this.url('/drive/v3/changes', { pageToken, pageSize: '1000', spaces: 'drive', includeRemoved: 'true', fields: CHANGE_FIELDS }), init: { method: 'GET' } }));
    const b = await this.json<{ changes?: DriveChange[]; nextPageToken?: string; newStartPageToken?: string }>(res);
    const tok = (t?: string) => (t && PAGE_TOKEN.test(t) ? t : null);
    const changes = (b.changes ?? []).filter((c) => typeof c?.fileId === 'string' && DRIVE_ID.test(c.fileId));
    return { changes, next: tok(b.nextPageToken), newStart: tok(b.newStartPageToken) };
  }

  /** Moves the file to the Drive trash (recoverable by the owner for 30 days); never deletes for good. */
  async trash(fileId: string): Promise<void> {
    assertId(fileId);
    const body = JSON.stringify({ trashed: true });
    await this.call(() => ({ url: this.url(`/drive/v3/files/${fileId}`, { fields: 'id' }), init: { method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body } }));
  }

  /** Storage quota and the account (health check, works with drive.file). Absent limit = unlimited. */
  async about(): Promise<{ limit: number | null; usage: number; usageInDrive: number; email: string | null }> {
    const res = await this.call(() => ({ url: this.url('/drive/v3/about', { fields: 'storageQuota,user(emailAddress)' }), init: { method: 'GET' } }));
    const b = await this.json<{ storageQuota?: { limit?: string; usage?: string; usageInDrive?: string }; user?: { emailAddress?: string } }>(res);
    const q = b.storageQuota ?? {};
    return { limit: q.limit !== undefined ? Number(q.limit) : null, usage: Number(q.usage ?? 0), usageInDrive: Number(q.usageInDrive ?? 0), email: b.user?.emailAddress ?? null };
  }
}
