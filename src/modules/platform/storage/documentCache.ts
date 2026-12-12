/**
 * Process-local caches for documents read from Google Drive (used by googleDrive/driveProvider.ts):
 *
 * - ByteCache: recently opened documents' bytes. MEMORY ONLY: never written to disk, gone when the
 *   process stops. Bounded by a total byte budget and a per-file limit (least recently used goes
 *   first) and by a time to live. Drive stays the only lasting store of a document that moved there
 *   (docs/GOOGLE-DRIVE-COMPLIANCE.md: the server keeps no copy).
 * - TtlSet: "Google confirmed this file is still ours, unchanged and not in the trash", trusted for a
 *   short time so that a document opened again needs no metadata call.
 * - SingleFlight: one Google request for many simultaneous requests of the same document.
 *
 * Keys always start with `<tenantId>|<storageAccountId>|`, and include the Drive file id, the stored
 * MD5 and the Insuraa document id: one agency's entry can never answer another agency's request, and
 * a changed file (other MD5) never matches an old entry. Callers check who may see the document
 * BEFORE asking the cache (documentStorage.ts), exactly as before.
 * Nothing here is shared between server processes; each one keeps its own short-lived copies.
 */

export interface CacheStats {
  hits: number;
  misses: number;
  entries: number;
  bytes: number;
}

export class ByteCache {
  private readonly rows = new Map<string, { bytes: Buffer; expires: number }>();
  private used = 0;
  private hits = 0;
  private misses = 0;

  constructor(private readonly o: { maxBytes: number; maxItemBytes: number; ttlMs: number; now?: () => number }) {}

  get enabled() {
    return this.o.maxBytes > 0 && this.o.maxItemBytes > 0 && this.o.ttlMs > 0;
  }

  /** The largest document kept. */
  get maxItemBytes() {
    return Math.min(this.o.maxItemBytes, this.o.maxBytes);
  }

  /** Whether a document of this size would be kept (callers skip buffering otherwise). */
  accepts(size: number) {
    return this.enabled && size <= Math.min(this.o.maxItemBytes, this.o.maxBytes);
  }

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  get(key: string): Buffer | null {
    const row = this.rows.get(key);
    if (!row) {
      this.misses++;
      return null;
    }
    this.rows.delete(key);
    if (row.expires <= this.now()) {
      this.used -= row.bytes.length;
      this.misses++;
      return null;
    }
    this.rows.set(key, row); // most recently used last
    this.hits++;
    return row.bytes;
  }

  set(key: string, bytes: Buffer) {
    if (!this.accepts(bytes.length)) return;
    this.delete(key);
    while (this.used + bytes.length > this.o.maxBytes && this.rows.size) {
      const [oldest] = this.rows.keys();
      this.delete(oldest);
    }
    this.rows.set(key, { bytes, expires: this.now() + this.o.ttlMs });
    this.used += bytes.length;
  }

  delete(key: string) {
    const row = this.rows.get(key);
    if (!row) return;
    this.rows.delete(key);
    this.used -= row.bytes.length;
  }

  /** Drops every entry whose key starts with `prefix` (an account disconnected, a file changed). */
  deleteWhere(match: (key: string) => boolean) {
    for (const key of [...this.rows.keys()]) if (match(key)) this.delete(key);
  }

  clear() {
    this.rows.clear();
    this.used = 0;
  }

  stats(): CacheStats {
    return { hits: this.hits, misses: this.misses, entries: this.rows.size, bytes: this.used };
  }
}

export class TtlSet {
  private readonly rows = new Map<string, number>();
  constructor(private readonly o: { ttlMs: number; maxEntries?: number; now?: () => number }) {}

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  has(key: string) {
    const until = this.rows.get(key);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.rows.delete(key);
    return false;
  }

  add(key: string) {
    if (this.o.ttlMs <= 0) return;
    this.rows.delete(key);
    const max = this.o.maxEntries ?? 20_000;
    while (this.rows.size >= max) {
      const [oldest] = this.rows.keys();
      this.rows.delete(oldest);
    }
    this.rows.set(key, this.now() + this.o.ttlMs);
  }

  delete(key: string) {
    this.rows.delete(key);
  }

  deleteWhere(match: (key: string) => boolean) {
    for (const key of [...this.rows.keys()]) if (match(key)) this.rows.delete(key);
  }

  clear() {
    this.rows.clear();
  }
}

/** Runs `fn` once per key at a time; callers arriving meanwhile share its result (or its error). */
export class SingleFlight<T> {
  private readonly running = new Map<string, Promise<T>>();

  run(key: string, fn: () => Promise<T>): Promise<T> {
    const current = this.running.get(key);
    if (current) return current;
    const p = fn().finally(() => {
      if (this.running.get(key) === p) this.running.delete(key);
    });
    this.running.set(key, p);
    return p;
  }

  get size() {
    return this.running.size;
  }
}

/** The caches of one server process for Drive documents. */
export interface DriveCaches {
  content: ByteCache;
  verified: TtlSet;
  /** Metadata checks in progress, by key. */
  verifying: SingleFlight<void>;
  /** Whole-document downloads in progress, by key: the bytes once complete and checked, or null. */
  loading: Map<string, Promise<Buffer | null>>;
}

export const createDriveCaches = (o: { maxBytes: number; maxItemBytes: number; ttlMs: number; verifyTtlMs: number; now?: () => number }): DriveCaches => ({
  content: new ByteCache({ maxBytes: o.maxBytes, maxItemBytes: o.maxItemBytes, ttlMs: o.ttlMs, now: o.now }),
  verified: new TtlSet({ ttlMs: o.verifyTtlMs, now: o.now }),
  verifying: new SingleFlight<void>(),
  loading: new Map(),
});

/** Key of one stored Drive document. Every part is validated upstream (ids, MD5). */
export const driveCacheKey = (p: { tenantId: string; accountId: string; fileId: string; md5: string; documentId: string }) =>
  `${p.tenantId}|${p.accountId}|${p.fileId}|${p.md5}|${p.documentId}`;

/** Forget everything of one account (disconnected, reconnected, access revoked). */
export const forgetAccount = (caches: DriveCaches, tenantId: string, accountId: string) => {
  const prefix = `${tenantId}|${accountId}|`;
  caches.content.deleteWhere((k) => k.startsWith(prefix));
  caches.verified.deleteWhere((k) => k.startsWith(prefix));
};

/** Forget one Drive file of an account (trashed, changed, deleted in Insuraa). */
export const forgetFile = (caches: DriveCaches, tenantId: string, accountId: string, fileId: string) => {
  const prefix = `${tenantId}|${accountId}|${fileId}|`;
  caches.content.deleteWhere((k) => k.startsWith(prefix));
  caches.verified.deleteWhere((k) => k.startsWith(prefix));
};
