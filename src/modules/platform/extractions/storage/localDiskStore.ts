/**
 * TempFileStore on the local disk (EXTRACTION_TMP_DIR, default <OS temp>/insuraa-extractions).
 *
 * - Files are named by random keys (never by the user's file name) and kept in a folder only this
 *   process's user can open (mode 0700). Uploads in progress go to `incoming/`.
 * - nodeId = EXTRACTION_NODE_ID, or the machine hostname. A job is claimed only by a worker whose
 *   store has the same nodeId, so no instance ever tries a file it can't reach.
 * - sweep() removes files of jobs that are no longer active (also files left by a crash).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { env } from '../../../../config/env.js';
import { TempFileStore } from './tempFileStore.js';

const KEY = /^[a-f0-9]{32}$/;
const FILE = /^([a-f0-9]{32})\.pdf$/;

export class LocalDiskStore implements TempFileStore {
  readonly nodeId: string;
  private readonly root: string;
  private ready: Promise<void> | null = null;

  constructor(root = env.EXTRACTION_TMP_DIR ?? path.join(os.tmpdir(), 'insuraa-extractions'), nodeId = env.EXTRACTION_NODE_ID ?? LocalDiskStore.hostId()) {
    this.root = path.resolve(root);
    this.nodeId = nodeId;
  }

  static hostId(): string {
    return (os.hostname().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64) || 'local-node');
  }

  private ensure(): Promise<void> {
    this.ready ??= (async () => {
      await fsp.mkdir(path.join(this.root, 'incoming'), { recursive: true, mode: 0o700 });
      await fsp.chmod(this.root, 0o700).catch(() => undefined);
    })();
    return this.ready;
  }

  async incomingDir(): Promise<string> {
    await this.ensure();
    return path.join(this.root, 'incoming');
  }

  newKey(): string {
    return crypto.randomBytes(16).toString('hex');
  }

  pathOf(key: string): string {
    if (!KEY.test(key)) throw new Error('Invalid storage key.');
    return path.join(this.root, `${key}.pdf`);
  }

  async adopt(uploadedPath: string): Promise<string> {
    await this.ensure();
    const incoming = path.resolve(path.join(this.root, 'incoming'));
    if (path.dirname(path.resolve(uploadedPath)) !== incoming) throw new Error('Upload is outside the incoming folder.');
    const key = this.newKey();
    await fsp.rename(uploadedPath, this.pathOf(key));
    return key;
  }

  async exists(key: string): Promise<boolean> {
    return fsp.access(this.pathOf(key)).then(() => true, () => false);
  }

  async sha256(key: string): Promise<string | null> {
    if (!(await this.exists(key))) return null;
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      fs.createReadStream(this.pathOf(key))
        .on('data', (chunk) => hash.update(chunk))
        .on('error', reject)
        .on('end', () => resolve(hash.digest('hex')));
    });
  }

  read(key: string): Promise<Buffer> {
    return fsp.readFile(this.pathOf(key));
  }

  async size(key: string): Promise<number | null> {
    return fsp.stat(this.pathOf(key)).then((s) => s.size, () => null);
  }

  async remove(key: string): Promise<void> {
    if (!KEY.test(key)) return;
    // Retries: on Windows a just-written file can be locked for a moment (antivirus, indexing).
    await fsp.rm(this.pathOf(key), { force: true, maxRetries: 5, retryDelay: 100 });
  }

  canAccess(nodeId: string): boolean {
    return nodeId === this.nodeId;
  }

  async sweep(keep: Set<string>, olderThanMs = 0): Promise<number> {
    await this.ensure();
    let removed = 0;
    const now = Date.now();
    for (const name of await fsp.readdir(this.root)) {
      const match = FILE.exec(name);
      if (!match || keep.has(match[1])) continue;
      await fsp.rm(path.join(this.root, name), { force: true });
      removed++;
    }
    // Uploads that never finished (or were refused) and are older than the given age.
    const incoming = path.join(this.root, 'incoming');
    for (const name of await fsp.readdir(incoming)) {
      const full = path.join(incoming, name);
      const stat = await fsp.stat(full).catch(() => null);
      if (stat && now - stat.mtimeMs >= olderThanMs) {
        await fsp.rm(full, { force: true });
        removed++;
      }
    }
    return removed;
  }
}

let store: TempFileStore | null = null;
/** The store used by uploads and the worker (tests may replace it). */
export const getTempFileStore = (): TempFileStore => (store ??= new LocalDiskStore());
export const setTempFileStore = (next: TempFileStore | null): void => {
  store = next;
};
