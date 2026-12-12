/**
 * Sends a stored document (server disk or Google Drive, documentStorage.ts prepareStored) to the
 * person who may see it. The caller has already checked access and found the record.
 *
 * - ETag: a strong validator of the document's bytes. A stored document's bytes never change (a new
 *   upload is a new document), so the tag is derived from its ids and checksum, without reading it.
 *   It is the same whether the document is on the server or in Drive.
 * - If-None-Match with that tag: 304, and nothing is read from the disk or from Google. The browser
 *   app keeps documents in memory for the session and asks this way (lib/documentCache.ts).
 * - Range (one range, bytes=a-b | a- | -n): 206 with only those bytes, read from the disk, the
 *   in-memory Drive cache, or asked from Google as a range. If-Range is honoured. Several ranges or a
 *   malformed header: the whole document (200), as HTTP allows. Out of bounds: 416.
 * - HEAD: the headers only; nothing is read.
 * - Privacy: Cache-Control private, no-store, as before. No shared cache (proxy, CDN) and no browser
 *   disk cache keeps a document; the app's in-memory copy disappears with the tab or at sign-out.
 *   nosniff, and a sandbox CSP for a document opened directly in a tab.
 * - The response is piped with stream.pipeline: when the person cancels, the disk or Google read
 *   stops too.
 */
import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import { Request, Response } from 'express';
import { ApiError } from '../../../core/http/apiError.js';
import { ByteRange } from './googleDrive/driveClient.js';
import { StoredContent } from './documentStorage.js';

export interface DeliverableDocument {
  content: StoredContent;
  fileName: string;
  mimeType: string;
  /** Size in bytes, when the record knows it (needed for ranges and Content-Length). */
  sizeBytes?: number | null;
  /** documentEtag(...) of the record. */
  etag: string;
}

/** A strong ETag from values that identify the stored bytes (document id, checksum, size). */
export const documentEtag = (...parts: (string | number | null | undefined)[]) =>
  `"${crypto.createHash('sha256').update(parts.map((p) => String(p ?? '')).join('|')).digest('base64url').slice(0, 32)}"`;

/** True when an If-None-Match header names this tag (or *). Weak comparison, as RFC 9110 says for this header. */
export const matchesEtag = (header: string | undefined, etag: string) => {
  if (!header) return false;
  const bare = etag.replace(/^W\//, '');
  return header.split(',').some((t) => {
    const v = t.trim();
    return v === '*' || v.replace(/^W\//, '') === bare;
  });
};

/**
 * The single byte range asked for, null for "send everything", or 'unsatisfiable' (416).
 * Only `bytes=` with exactly one range is honoured.
 */
export const parseRange = (header: string | undefined, size: number): ByteRange | null | 'unsatisfiable' => {
  if (!header || !Number.isSafeInteger(size) || size < 0) return null;
  const m = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1].length > 15 || m[2].length > 15) return null;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (m[2] !== '' && Number(m[2]) < start) return null; // invalid: ignored
  if (start >= size) return 'unsatisfiable';
  return { start, end };
};

const disposition = (kind: 'inline' | 'attachment', fileName: string) => {
  const ascii = fileName.replace(/[^\w.\- ]+/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
};

export const sendStoredDocument = async (req: Request, res: Response, doc: DeliverableDocument, opts: { disposition?: 'inline' | 'attachment' } = {}): Promise<void> => {
  const size = typeof doc.sizeBytes === 'number' && Number.isSafeInteger(doc.sizeBytes) && doc.sizeBytes >= 0 ? doc.sizeBytes : null;
  const common = () => {
    res.setHeader('ETag', doc.etag);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (size !== null) res.setHeader('Accept-Ranges', 'bytes');
  };

  if (matchesEtag(req.get('if-none-match'), doc.etag)) {
    common();
    res.status(304).end();
    return;
  }

  let range: ByteRange | null = null;
  if (size !== null && req.get('range')) {
    const ifRange = req.get('if-range');
    const parsed = ifRange && ifRange.trim() !== doc.etag ? null : parseRange(req.get('range'), size);
    if (parsed === 'unsatisfiable') {
      common();
      res.setHeader('Content-Range', `bytes */${size}`);
      throw new ApiError(416, 'The requested part of the document does not exist.', undefined, 'RANGE_NOT_SATISFIABLE');
    }
    range = parsed;
  }

  const head = req.method === 'HEAD';
  // Read before any header is set: a failure (missing file, Drive not answering) is then sent as
  // the usual JSON error.
  const opened = head ? null : await doc.content.open(range);
  if (!head && !opened) throw ApiError.notFound('Document file not found');

  common();
  res.setHeader('Content-Type', doc.mimeType);
  res.setHeader('Content-Disposition', disposition(opts.disposition ?? 'inline', doc.fileName));
  // Opened directly in a browser tab, the document runs in a sandbox (no scripts, no same-origin access).
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  if (opened?.status === 206 && range && size !== null) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    res.setHeader('Content-Length', String(range.end - range.start + 1));
  } else if (size !== null) {
    res.setHeader('Content-Length', String(size));
  }
  if (head || !opened) {
    res.end();
    return;
  }
  pipeline(opened.stream, res, () => undefined);
};
