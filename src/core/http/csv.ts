/**
 * CSV download for the "Export to Excel" buttons: UTF-8 with a byte-order mark so Excel opens
 * the file with the right characters (e.g. the rupee sign), every value quoted, and values that
 * start with = + - @ prefixed with ' so a spreadsheet never runs them as formulas. Long numbers and
 * numbers with a leading zero (policy numbers, some mobiles) are written so Excel keeps them exactly
 * instead of showing 1.23E+15 or dropping the zero. Dates are India dates.
 */
import { Response } from 'express';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
/** YYYY-MM-DD in India time: a record made at 1 am in India belongs to that day, not the UTC one. */
export const indiaDay = (d?: Date | string | null): string => (d ? new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10) : '');

const cell = (value: unknown): string => {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^(0\d+|\d{12,})$/.test(s)) return `"=""${s}"""`;
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

export const toCsv = (rows: unknown[][]): string => '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

export const sendCsv = (res: Response, fileName: string, rows: unknown[][], truncated = false): void => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^\w.\-]+/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  // Exposed through CORS so the app can tell the user the file holds only the first rows.
  res.setHeader('X-Export-Truncated', truncated ? 'true' : 'false');
  res.send(toCsv(rows));
};
