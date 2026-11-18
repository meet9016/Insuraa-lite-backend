/**
 * Contact details as they arrive from forms and policy PDFs: normalising mobile numbers, emails and
 * person names so records can be compared, including partly hidden (masked) values.
 *
 * Mobile numbers
 *   - Full: digits only, Indian country code / trunk 0 removed ("+91 98765-43210" -> "9876543210").
 *   - Masked: printed partly hidden ("XXXXXX9901", "******9901", "98XXXXXX05"). The printed value
 *     is kept as is; only the visible digits are used, and only as a weak hint: four matching digits
 *     never prove two people are the same.
 * Emails: lower-case; a local part with * or xxx is masked (never used to match).
 * Names: lower-case, titles (Mr, Smt, Dr, ...) and punctuation removed, spaces collapsed.
 */

const MASK_CHAR = /[x*•#]/i;

export interface MobileInfo {
  /** As entered or printed. */
  raw: string;
  /** Partly hidden in the source. */
  masked: boolean;
  /** Full 10-digit number (null when masked or not a full Indian mobile). */
  digits: string | null;
  /** Last four digits when they are visible (full numbers, or masked ones ending in 4+ digits). */
  last4: string | null;
  /** Masked: the visible pattern, one character per position ("d" hidden), e.g. "dddddd9901". */
  pattern: string | null;
}

const stripCountry = (d: string) => {
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d;
};

export const parseMobile = (raw?: string | null): MobileInfo | null => {
  const value = (raw ?? '').trim();
  if (!value) return null;
  if (MASK_CHAR.test(value)) {
    // Keep only digits and mask characters; drop a leading +91.
    let chars = value.replace(/^\+?91[\s-]+/, '').replace(/[^0-9x*•#]/gi, '').toLowerCase();
    if (chars.length === 12 && chars.startsWith('91')) chars = chars.slice(2);
    const pattern = chars.replace(/[x*•#]/g, 'd');
    const tail = pattern.match(/(\d+)$/)?.[1] ?? '';
    return { raw: value, masked: true, digits: null, last4: tail.length >= 4 ? tail.slice(-4) : null, pattern };
  }
  const digits = stripCountry(value.replace(/\D/g, ''));
  if (digits.length < 4) return { raw: value, masked: false, digits: null, last4: null, pattern: null };
  return { raw: value, masked: false, digits: digits.length === 10 ? digits : null, last4: digits.slice(-4), pattern: null };
};

/** Is the masked number consistent with this full one (every visible digit in its place)? */
export const maskedFits = (masked: MobileInfo, fullDigits: string): boolean => {
  if (!masked.pattern || fullDigits.length !== 10) return false;
  const visible = masked.pattern.replace(/d/g, '').length;
  if (visible < 2) return false;
  if (masked.pattern.length === 10) return [...masked.pattern].every((c, i) => c === 'd' || c === fullDigits[i]);
  // Shorter pattern (e.g. "xxxx9901"): compare the visible ending only.
  const tail = masked.pattern.match(/(\d+)$/)?.[1] ?? '';
  return tail.length >= 2 && fullDigits.endsWith(tail);
};

/** "98765 43210" -> "98765 43210" masked for display: "98xxxxxx10". */
export const showMobile = (digits?: string | null) => (digits && digits.length === 10 ? `${digits.slice(0, 2)}xxxxxx${digits.slice(-2)}` : digits ?? '');

export interface EmailInfo {
  raw: string;
  masked: boolean;
  /** Lower-case address (null when masked or not an address). */
  email: string | null;
}

export const parseEmail = (raw?: string | null): EmailInfo | null => {
  const value = (raw ?? '').trim();
  if (!value) return null;
  const [local = '', domain = ''] = value.toLowerCase().split('@');
  const masked = /\*|x{3,}/i.test(local);
  const valid = !masked && !!local && /^[^\s@]+\.[^\s@]{2,}$/.test(domain);
  return { raw: value, masked, email: valid ? `${local}@${domain}` : null };
};

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'shri', 'shree', 'sri', 'smt', 'kumari', 'km', 'master', 'baby', 'mst', 'late']);

/** "Mr. Rajesh  K. Kapadia" -> "rajesh k kapadia". */
export const normalizeName = (name?: string | null): string =>
  (name ?? '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !TITLES.has(w))
    .join(' ');

/** The family name: last word of at least 3 letters ("" when none). */
export const surnameOf = (name?: string | null): string => {
  const words = normalizeName(name).split(' ').filter(Boolean);
  const last = words.length > 1 ? words[words.length - 1] : '';
  return last.length >= 3 ? last : '';
};

/**
 * Same person by name: identical once normalised, or the same first and last name with a middle
 * name or initial added or left out ("Rajesh Kapadia" ~ "Rajesh K Kapadia").
 */
export const sameName = (a?: string | null, b?: string | null): boolean => {
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const wx = x.split(' ');
  const wy = y.split(' ');
  return wx.length > 1 && wy.length > 1 && wx[0] === wy[0] && wx[wx.length - 1] === wy[wy.length - 1];
};

/** A full Indian PAN (5 letters, 4 digits, 1 letter), upper-cased; null when missing, masked or invalid. */
export const parsePan = (raw?: string | null): string | null => {
  const v = (raw ?? '').toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(v) ? v : null;
};

/** The 6-digit Indian pincode in an address, or null. */
export const pincodeOf = (address?: string | null): string | null => (address ?? '').match(/(?:^|\D)([1-9]\d{2}\s?\d{3})(?:\D|$)/)?.[1]?.replace(/\s/g, '') ?? null;

/** Derived, searchable contact fields for a stored mobile number. */
export const mobileKeys = (raw?: string | null) => {
  const m = parseMobile(raw);
  return { phoneDigits: m?.digits ?? null, phoneLast4: m?.last4 ?? null, phoneMasked: !!m?.masked };
};
