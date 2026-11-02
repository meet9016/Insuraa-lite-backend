/**
 * PDF work for extraction jobs, run in a separate worker thread so a huge or hostile PDF can't block
 * the API, can't use unlimited memory, and is stopped hard on timeout (worker.terminate()).
 *
 *   limitPages(in, out, maxPages)  pdf-lib: opens the ORIGINAL, refuses encrypted / corrupt / empty
 *                                  files, writes a NEW PDF with only pages 1..maxPages, re-opens that
 *                                  copy and checks its page count (pdf-lib AND pdf.js, independently).
 *   readText(path, maxPages)       pdf.js: text of each page of the LIMITED copy (checks it has at most
 *                                  maxPages pages first). Never used on the original.
 *
 * The thread code is plain JavaScript (eval worker), so it runs the same under tsx and compiled dist.
 * Errors come back as safe codes only; no document content is ever logged.
 */
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

export class PdfError extends Error {
  constructor(readonly code: PdfErrorCode) {
    super(code);
  }
}
export type PdfErrorCode = 'PDF_ENCRYPTED' | 'PDF_CORRUPT' | 'PDF_NO_PAGES' | 'PDF_LIMIT_FAILED' | 'PDF_TIMEOUT' | 'PDF_PROCESSING_FAILED';
/** Input problems: the user's file, not our failure (no refund). */
export const INPUT_PDF_ERRORS: readonly PdfErrorCode[] = ['PDF_ENCRYPTED', 'PDF_CORRUPT', 'PDF_NO_PAGES'];

const THREAD_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const crypto = require('node:crypto');
const fail = (code) => { const e = new Error(code); e.pdfCode = code; throw e; };

async function openWithPdfjs(bytes) {
  const pdfjs = await import(workerData.pdfjsUrl);
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0, stopAtErrors: false });
  try {
    return { task, pdf: await task.promise };
  } catch (e) {
    await task.destroy().catch(() => {});
    if (e && e.name === 'PasswordException') fail('PDF_ENCRYPTED');
    fail('PDF_CORRUPT');
  }
}

async function limitPages({ inPath, outPath, maxPages }) {
  const { PDFDocument } = require(workerData.pdfLibPath);
  const bytes = fs.readFileSync(inPath);
  let src;
  try {
    src = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    if (/encrypted/i.test(String(e && e.message))) fail('PDF_ENCRYPTED');
    fail('PDF_CORRUPT');
  }
  let originalPages;
  try { originalPages = src.getPageCount(); } catch { fail('PDF_CORRUPT'); }
  if (!originalPages) fail('PDF_NO_PAGES');
  const keep = Math.min(originalPages, maxPages);
  const out = await PDFDocument.create();
  try {
    const copied = await out.copyPages(src, Array.from({ length: keep }, (_, i) => i));
    for (const page of copied) out.addPage(page);
  } catch { fail('PDF_CORRUPT'); }
  const limited = Buffer.from(await out.save());
  // Independent checks of the copy that will be used from now on.
  const again = await PDFDocument.load(limited, { updateMetadata: false });
  if (again.getPageCount() !== keep || keep > maxPages) fail('PDF_LIMIT_FAILED');
  const { task, pdf } = await openWithPdfjs(limited);
  const pdfjsPages = pdf.numPages;
  await task.destroy();
  if (pdfjsPages !== keep) fail('PDF_LIMIT_FAILED');
  fs.writeFileSync(outPath, limited, { mode: 0o600 });
  return { originalPages, processedPages: keep, limitedSha256: crypto.createHash('sha256').update(limited).digest('hex'), limitedBytes: limited.length };
}

/**
 * The page text as printed: items grouped into lines by their vertical position (top to bottom),
 * left to right within a line; a wide gap between two pieces of text (a table column) becomes " | ".
 * Keeps tables readable for the AI ("Goods & Services Tax (GST) | 5,356.72") instead of one long run.
 */
function pageText(items) {
  const rows = [];
  for (const it of items) {
    if (typeof it.str !== 'string' || !it.str.trim() || !Array.isArray(it.transform)) continue;
    const s = it.str.replace(/\s+/g, ' ').trim();
    const x = it.transform[4];
    const y = it.transform[5];
    const h = Math.abs(it.transform[3]) || it.height || 10;
    const w = it.width > 0 ? it.width : s.length * h * 0.5;
    let row = rows.find((r) => Math.abs(r.y - y) <= Math.max(2, Math.min(h, r.h) * 0.5));
    if (!row) {
      row = { y, h, items: [] };
      rows.push(row);
    }
    row.items.push({ x, w, h, s });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows
    .map((r) => {
      r.items.sort((a, b) => a.x - b.x);
      let out = '';
      let end = null;
      for (const i of r.items) {
        if (end === null) out = i.s;
        else {
          const gap = i.x - end;
          out += (gap > Math.max(8, i.h * 1.5) ? ' | ' : gap > i.h * 0.15 ? ' ' : '') + i.s;
        }
        end = Math.max(end ?? 0, i.x + i.w);
      }
      return out;
    })
    .join('\n');
}

async function readText({ path, maxPages }) {
  const { task, pdf } = await openWithPdfjs(fs.readFileSync(path));
  try {
    if (pdf.numPages > maxPages) fail('PDF_LIMIT_FAILED');
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const text = pageText(content.items).slice(0, 20000);
      pages.push({ page: n, chars: text.length, text });
      page.cleanup();
    }
    return { numPages: pdf.numPages, pages };
  } finally {
    await task.destroy().catch(() => {});
  }
}

(async () => {
  try {
    const run = workerData.task === 'limit' ? limitPages : readText;
    parentPort.postMessage({ ok: true, value: await run(workerData.args) });
  } catch (e) {
    parentPort.postMessage({ ok: false, code: (e && e.pdfCode) || 'PDF_PROCESSING_FAILED' });
  }
})();
`;

const pdfLibPath = require.resolve('pdf-lib');
const pdfjsUrl = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href;

const run = <T>(task: 'limit' | 'text', args: Record<string, unknown>, timeoutMs: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(THREAD_SOURCE, {
      eval: true,
      workerData: { task, args, pdfLibPath, pdfjsUrl },
      resourceLimits: { maxOldGenerationSizeMb: 1024 },
      stdout: true,
      stderr: true, // pdf.js warnings never reach the logs (they can quote document text)
    });
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => done(() => reject(new PdfError('PDF_TIMEOUT'))), Math.max(1000, timeoutMs));
    worker.on('message', (msg: { ok: boolean; value?: T; code?: PdfErrorCode }) => done(() => (msg.ok ? resolve(msg.value as T) : reject(new PdfError(msg.code ?? 'PDF_PROCESSING_FAILED')))));
    worker.on('error', () => done(() => reject(new PdfError('PDF_PROCESSING_FAILED'))));
    worker.on('exit', () => done(() => reject(new PdfError('PDF_PROCESSING_FAILED'))));
  });

export interface LimitResult {
  originalPages: number;
  processedPages: number;
  limitedSha256: string;
  limitedBytes: number;
}
export interface TextResult {
  numPages: number;
  pages: { page: number; chars: number; text: string }[];
}

export const limitPages = (inPath: string, outPath: string, maxPages: number, timeoutMs: number) => run<LimitResult>('limit', { inPath, outPath, maxPages }, timeoutMs);
export const readText = (path: string, maxPages: number, timeoutMs: number) => run<TextResult>('text', { path, maxPages }, timeoutMs);
