/**
 * Generated sample PDFs for tests (no real policies, no personal data).
 *   textPdf(n)          n pages, page N says "Sample text for page N."
 *   scannedPdf(n)       n image-only pages (no text layer), like a scan
 *   mixedPdf(kinds)     e.g. ['text','image','text']
 *   encryptedPdf()      a PDF whose trailer declares encryption
 *   corruptPdf()        starts like a PDF but isn't one
 *   bigScanPdf(n, px)   image pages with incompressible pixels (size grows with px)
 *   tablePdf()          one page with a two-column premium table (labels left, amounts right)
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { PDFDocument, StandardFonts } from 'pdf-lib';

/** A minimal RGB PNG; `random` makes the pixels incompressible (large files). */
export const png = (w: number, h: number, random = false): Buffer => {
  const row = 1 + w * 3;
  const raw = random ? crypto.randomBytes(row * h) : Buffer.alloc(row * h, 200);
  for (let y = 0; y < h; y++) raw[y * row] = 0;
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: random ? 0 : 6 })), chunk('IEND', Buffer.alloc(0))]);
};

export const mixedPdf = async (kinds: ('text' | 'image')[], imagePx = 40, random = false): Promise<Buffer> => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let image = null;
  for (let i = 0; i < kinds.length; i++) {
    const page = doc.addPage([300, 300]);
    if (kinds[i] === 'text') {
      page.drawText(`Sample text for page ${i + 1}. Policy holder Sample Holder, policy SAMPLE-0001.`, { x: 10, y: 150, size: 7, font });
    } else {
      const img = random || !image ? await doc.embedPng(png(imagePx, imagePx, random)) : image;
      image = img;
      page.drawImage(img, { x: 0, y: 0, width: 300, height: 300 });
    }
  }
  return Buffer.from(await doc.save());
};

export const textPdf = (n: number) => mixedPdf(Array(n).fill('text'));
export const scannedPdf = (n: number) => mixedPdf(Array(n).fill('image'));
export const bigScanPdf = (n: number, px: number) => mixedPdf(Array(n).fill('image'), px, true);

export const encryptedPdf = async (): Promise<Buffer> => {
  const doc = await PDFDocument.load(await textPdf(3));
  doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: 'Standard', V: 1, R: 2 }));
  return Buffer.from(await doc.save());
};

export const corruptPdf = () => Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog ... this is not a real pdf\n%%EOF\n');

export const pageCount = async (bytes: Buffer) => (await PDFDocument.load(bytes)).getPageCount();

/** A premium table: each label on the left, its amount far to the right on the same line. */
export const tablePdf = async (): Promise<Buffer> => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  const rows: [string, string][] = [
    ['Care Supreme', '26,641.13'],
    ['Goods & Services Tax (GST)', '5,356.72'],
    ['Total', '35,116.00'],
  ];
  rows.forEach(([label, amount], i) => {
    page.drawText(label, { x: 40, y: 300 - i * 20, size: 10, font });
    page.drawText(amount, { x: 420, y: 300 - i * 20, size: 10, font });
  });
  page.drawText('Premium Details', { x: 40, y: 340, size: 12, font });
  return Buffer.from(await doc.save());
};
