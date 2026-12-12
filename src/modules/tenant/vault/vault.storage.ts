/**
 * Files of the customer document vault (DOCUMENT_SECURITY.md).
 *
 * - CustomerDocumentStore (interface) / LocalVaultStore: private folder CUSTOMER_DOCUMENTS_DIR,
 *   <root>/<tenantId>/<customerId>/<documentId>/<versionId>.bin. Every path segment is a server-made
 *   ObjectId; the resolved path must stay inside the root (no traversal); files 0600, folders 0700.
 *   Never served statically: content only flows through authorized endpoints. Another provider can
 *   replace LocalVaultStore later without touching vault business logic.
 * - receiveVaultFile: Multer to a private temp folder, random name, one file, size limit.
 * - inspectUpload: the CONTENT decides the type (PDF / JPEG / PNG signatures), never the client's
 *   MIME type or extension; PDFs with active content (JavaScript, launch actions, embedded files, XFA)
 *   or encryption are refused; image dimensions are bounded; trailing data after the image end is refused.
 * - MalwareScanner: clamav (clamd INSTREAM) or dev_skip (development/test only; production refuses it).
 *   Passing validation does NOT make a file safe; scanning is a production requirement.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { PDFDocument } from 'pdf-lib';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';

const ID = /^[a-f0-9]{24}$/;

// ---------- store ----------

export interface StoredRef {
  tenantId: string;
  customerId: string;
  documentId: string;
  versionId: string;
}

export interface CustomerDocumentStore {
  put(ref: StoredRef, sourcePath: string): Promise<string>;
  /** The file (or one inclusive byte range of it), or null when it doesn't exist. */
  open(storageKey: string, range?: { start: number; end: number } | null): Promise<Readable | null>;
  remove(storageKey: string): Promise<void>;
  removeTenant(tenantId: string): Promise<void>;
}

export class LocalVaultStore implements CustomerDocumentStore {
  private readonly root: string;
  constructor(root = env.CUSTOMER_DOCUMENTS_DIR) {
    this.root = path.resolve(root);
  }

  private resolve(segments: string[]): string {
    if (segments.length !== 4 || !segments.every((s) => ID.test(s))) throw new Error('Invalid vault reference');
    const p = path.resolve(this.root, segments[0], segments[1], segments[2], `${segments[3]}.bin`);
    if (!p.startsWith(this.root + path.sep)) throw new Error('Vault path escapes the storage root');
    return p;
  }

  static keyOf(ref: StoredRef) {
    return `${ref.tenantId}/${ref.customerId}/${ref.documentId}/${ref.versionId}`;
  }

  private fromKey(key: string) {
    if (typeof key !== 'string') throw new Error('Invalid vault key');
    return this.resolve(key.split('/'));
  }

  async put(ref: StoredRef, sourcePath: string): Promise<string> {
    const key = LocalVaultStore.keyOf(ref);
    const target = this.fromKey(key);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.copyFile(sourcePath, target, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(target, 0o600).catch(() => undefined);
    return key;
  }

  async open(storageKey: string, range?: { start: number; end: number } | null): Promise<Readable | null> {
    const file = this.fromKey(storageKey);
    const real = await fsp.realpath(file).catch(() => null);
    if (!real || !real.startsWith(this.root + path.sep)) return null;
    return fs.createReadStream(real, range ? { start: range.start, end: range.end } : undefined);
  }

  async remove(storageKey: string): Promise<void> {
    await fsp.rm(this.fromKey(storageKey), { force: true });
  }

  async removeTenant(tenantId: string): Promise<void> {
    if (!ID.test(tenantId)) throw new Error('Invalid tenant id');
    await fsp.rm(path.join(this.root, tenantId), { recursive: true, force: true });
  }
}

let store: CustomerDocumentStore | null = null;
export const getVaultStore = (): CustomerDocumentStore => (store ??= new LocalVaultStore());
export const setVaultStore = (next: CustomerDocumentStore | null) => {
  store = next;
};

// ---------- upload ----------

export const vaultTempDir = async () => {
  const dir = path.resolve(env.CUSTOMER_UPLOAD_TMP_DIR ?? path.join(os.tmpdir(), 'insuraa-customer-uploads'));
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
};

const ALLOWED_EXT = new Set(['.pdf', '.jpg', '.jpeg', '.png']);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    vaultTempDir().then((d) => cb(null, d), (e) => cb(e as Error, ''));
  },
  filename: (_req, _file, cb) => cb(null, `${crypto.randomBytes(16).toString('hex')}.upload`),
});

/** One file in field `file`, written to the private temp folder (never into memory). */
export const receiveVaultFile = (req: Request, res: Response, next: NextFunction): void => {
  multer({
    storage,
    limits: { fileSize: env.CUSTOMER_UPLOAD_MAX_MB * 1024 * 1024, files: 1, fields: 8, fieldSize: 2048, parts: 10, headerPairs: 50 },
    fileFilter: (_req, file, cb) => {
      // Cheap early refusal only; the content check decides.
      if (!ALLOWED_EXT.has(path.extname(file.originalname ?? '').toLowerCase())) return cb(new ApiError(415, 'Upload a PDF, JPG or PNG file.', undefined, 'FILE_TYPE_NOT_ALLOWED'));
      cb(null, true);
    },
  }).single('file')(req, res, (error: unknown) => {
    if (!error) {
      if (!req.file) return next(ApiError.badRequest('Choose a file to upload.', 'FILE_REQUIRED'));
      return next();
    }
    if (error instanceof ApiError) return next(error);
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') return next(new ApiError(413, `The file is larger than ${env.CUSTOMER_UPLOAD_MAX_MB} MB.`, { maxMb: env.CUSTOMER_UPLOAD_MAX_MB }, 'FILE_TOO_LARGE'));
      if (error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE') return next(ApiError.badRequest('Upload one file at a time, in the "file" field.', 'ONE_FILE_ONLY'));
    }
    return next(ApiError.badRequest('The upload could not be read.', 'UPLOAD_INVALID'));
  });
};

/** Removes the temp file of a request (always called in finally). */
export const discardUpload = async (req: Request) => {
  if (req.file?.path) await fsp.rm(req.file.path, { force: true }).catch(() => undefined);
};

// ---------- content checks ----------

export interface InspectedFile {
  mimeType: 'application/pdf' | 'image/jpeg' | 'image/png';
  sizeBytes: number;
  sha256: string;
  pages: number | null;
}

const bad = (code: string, message: string, status = 422) => new ApiError(status, message, undefined, code);
const PDF_ACTIVE = /\/(JavaScript|JS|Launch|EmbeddedFile|EmbeddedFiles|RichMedia|XFA)\b/;
const MAX_PIXELS = 80_000_000;

const jpegSize = (b: Buffer): { w: number; h: number } | null => {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
};

/** Decides the type from the content and refuses anything not safe to keep. */
export const inspectUpload = async (filePath: string, declaredName: string): Promise<InspectedFile> => {
  const bytes = await fsp.readFile(filePath);
  if (bytes.length === 0) throw bad('FILE_UNREADABLE', 'The file is empty.');
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const ext = path.extname(declaredName).toLowerCase();
  const isPdf = bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'));
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  if (isPdf) {
    if (ext !== '.pdf') throw bad('FILE_CONTENT_MISMATCH', 'The file content does not match its name.', 415);
    const text = bytes.toString('latin1');
    if (PDF_ACTIVE.test(text)) throw bad('FILE_ACTIVE_CONTENT', 'PDFs with scripts, attachments or interactive forms are not accepted. Save it as a plain PDF and try again.');
    if (/\/Encrypt\b/.test(text)) throw bad('FILE_UNREADABLE', 'Password-protected PDFs are not accepted.');
    let pages: number;
    try {
      pages = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
    } catch {
      throw bad('FILE_UNREADABLE', 'The PDF could not be read.');
    }
    if (pages < 1 || pages > 200) throw bad('FILE_UNREADABLE', 'The PDF must have between 1 and 200 pages.');
    return { mimeType: 'application/pdf', sizeBytes: bytes.length, sha256, pages };
  }
  if (isJpeg) {
    if (!['.jpg', '.jpeg'].includes(ext)) throw bad('FILE_CONTENT_MISMATCH', 'The file content does not match its name.', 415);
    if (!(bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9)) throw bad('FILE_UNREADABLE', 'The image is incomplete or has extra data after it.');
    const size = jpegSize(bytes);
    if (!size || size.w < 1 || size.h < 1 || size.w > 12000 || size.h > 12000 || size.w * size.h > MAX_PIXELS) throw bad('FILE_UNREADABLE', 'The image size is not supported.');
    return { mimeType: 'image/jpeg', sizeBytes: bytes.length, sha256, pages: null };
  }
  if (isPng) {
    if (ext !== '.png') throw bad('FILE_CONTENT_MISMATCH', 'The file content does not match its name.', 415);
    const w = bytes.readUInt32BE(16);
    const h = bytes.readUInt32BE(20);
    if (w < 1 || h < 1 || w > 12000 || h > 12000 || w * h > MAX_PIXELS) throw bad('FILE_UNREADABLE', 'The image size is not supported.');
    const iend = bytes.lastIndexOf(Buffer.from('IEND'));
    if (iend < 0 || iend + 8 !== bytes.length) throw bad('FILE_UNREADABLE', 'The image is incomplete or has extra data after it.');
    return { mimeType: 'image/png', sizeBytes: bytes.length, sha256, pages: null };
  }
  throw bad('FILE_TYPE_NOT_ALLOWED', 'Upload a PDF, JPG or PNG file.', 415);
};

/** Display name: NFC, no control / bidi-override / path characters, ≤ 120 characters. */
export const cleanName = (name: string) =>
  name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩/\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);

// ---------- malware scanning ----------

export interface MalwareScanner {
  readonly name: string;
  scan(filePath: string): Promise<'clean' | 'infected' | 'error' | 'skipped_dev' | 'not_scanned'>;
}

class DevSkipScanner implements MalwareScanner {
  readonly name = 'dev_skip';
  async scan() {
    return 'skipped_dev' as const;
  }
}

/** MALWARE_SCAN_MODE=off: the operator chose to run without a virus scanner (no ClamAV on the server). */
class NoScanScanner implements MalwareScanner {
  readonly name = 'off';
  async scan() {
    return 'not_scanned' as const;
  }
}

/** clamd INSTREAM over TCP: <len32><chunk>... <0x00000000>; answer "stream: OK" or "... FOUND". */
export class ClamAvScanner implements MalwareScanner {
  readonly name = 'clamav';
  constructor(private readonly host = env.CLAMAV_HOST, private readonly port = env.CLAMAV_PORT, private readonly timeoutMs = 30_000) {}

  scan(filePath: string): Promise<'clean' | 'infected' | 'error'> {
    return new Promise((resolve) => {
      const socket = net.connect({ host: this.host, port: this.port });
      let answer = '';
      const done = (r: 'clean' | 'infected' | 'error') => {
        socket.destroy();
        resolve(r);
      };
      socket.setTimeout(this.timeoutMs, () => done('error'));
      socket.on('error', () => done('error'));
      socket.on('data', (d) => (answer += d.toString()));
      socket.on('end', () => done(/\bOK\b/.test(answer) && !/FOUND/.test(answer) ? 'clean' : /FOUND/.test(answer) ? 'infected' : 'error'));
      socket.on('connect', () => {
        socket.write('zINSTREAM\0');
        const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
        stream.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(buf.length);
          socket.write(len);
          socket.write(buf);
        });
        stream.on('end', () => socket.write(Buffer.alloc(4)));
        stream.on('error', () => done('error'));
      });
    });
  }
}

let scanner: MalwareScanner | null = null;
export const getScanner = (): MalwareScanner => (scanner ??= env.MALWARE_SCAN_MODE === 'clamav' ? new ClamAvScanner() : env.MALWARE_SCAN_MODE === 'off' ? new NoScanScanner() : new DevSkipScanner());
export const setScanner = (next: MalwareScanner | null) => {
  scanner = next;
};

/**
 * For files that are kept without a stored scan status (staff policy PDFs, commission attachments):
 * refuses an infected file (422 FILE_BLOCKED) and, when the scanner can't answer, the upload too
 * (503 SCAN_UNAVAILABLE), so an unchecked file is never kept. dev_skip passes (development only).
 */
export const assertCleanUpload = async (filePath: string): Promise<void> => {
  const result = await getScanner().scan(filePath);
  if (result === 'infected') throw new ApiError(422, 'This file was blocked by the security scan.', undefined, 'FILE_BLOCKED');
  if (result === 'error') throw ApiError.serviceUnavailable('The file could not be checked for viruses. Try again in a moment.', 'SCAN_UNAVAILABLE');
};
