/**
 * Shared Zod fields for contact details and dates, so every module applies the same rules.
 *
 * - indianMobile: a full 10-digit Indian mobile (starts 6-9; +91 / 0, spaces and dashes allowed).
 * - mobileOrMasked: the same, or a number partly hidden as printed on a policy PDF (XXXXXX5365),
 *   with at least 4 digits visible. Used for customers and family members, whose number may come
 *   from a PDF.
 * - storedMobile: empty, or an Indian mobile stored as its 10 digits.
 * - pincode / optionalPincode: a 6-digit Indian pincode.
 * - notFutureDate: YYYY-MM-DD, today (India time) at the latest.
 */
import { z } from 'zod';
import { parseMobile } from './contact.js';

export const MOBILE_MESSAGE = 'Enter a valid 10-digit mobile number';
const PINCODE_MESSAGE = 'Enter a valid 6-digit pincode';
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const isIndianMobile = (value: string) => {
  const parsed = parseMobile(value);
  return !parsed?.masked && /^[6-9]\d{9}$/.test(parsed?.digits ?? '') && /^[\d+\s-]+$/.test(value);
};

const isMobileOrMasked = (value: string) => {
  const parsed = parseMobile(value);
  if (!parsed) return false;
  if (!parsed.masked) return isIndianMobile(value);
  return /^[0-9xX*•#+\-\s]{6,20}$/.test(value) && (parsed.pattern ?? '').replace(/d/g, '').length >= 4;
};

export const indianMobile = z.string().trim().refine(isIndianMobile, MOBILE_MESSAGE);
export const mobileOrMasked = z.string().trim().refine(isMobileOrMasked, MOBILE_MESSAGE);
export const storedMobile = z
  .string()
  .trim()
  .refine((v) => v === '' || isIndianMobile(v), MOBILE_MESSAGE)
  .transform((v) => (v ? parseMobile(v)?.digits ?? v : ''));

export const pincode = z.string().trim().regex(/^[1-9]\d{5}$/, PINCODE_MESSAGE);
export const optionalPincode = z.string().trim().regex(/^([1-9]\d{5})?$/, PINCODE_MESSAGE);

export const notFutureDate = z
  .string()
  .date('Use YYYY-MM-DD')
  .refine((d) => d <= new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10), 'The date cannot be in the future');
