/**
 * Secret values of the customer app flows: invitation link tokens and codes, email OTPs and password
 * reset tokens. Only hashes are stored; comparisons are constant-time.
 *
 * - Link token: 32 random bytes, base64url (shown only inside the emailed link).
 * - Invitation code: 10 characters of Crockford base32 (no I, L, O, U), shown as XXXX-XXXX-XX;
 *   normalizeCode() accepts lower case, spaces/dashes and the usual look-alikes (O→0, I/L→1).
 * - OTP: 6 digits, HMAC-SHA256 keyed with JWT_SECRET and bound to the record id (same scheme as the
 *   registration SMS codes), so a code from one invitation never fits another.
 */
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

export const newLinkToken = () => crypto.randomBytes(32).toString('base64url');

export const newInvitationCode = () => {
  const bytes = crypto.randomBytes(10);
  let code = '';
  for (const b of bytes) code += CROCKFORD[b % 32];
  return code;
};

export const formatCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;

export const normalizeCode = (input: string) =>
  input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');

export const newOtp = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

export const otpHash = (recordId: Types.ObjectId, code: string) => crypto.createHmac('sha256', env.JWT_SECRET).update(`customer-otp:${recordId.toString()}:${code}`).digest('hex');

export const sameHash = (a: string | null | undefined, b: string) => {
  if (!a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
};

/** "r***@g***.com" — enough to recognise one's own address, not to learn someone else's. */
export const emailHint = (email: string) => {
  const [local = '', domain = ''] = email.split('@');
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local.slice(0, 1)}***@${host.slice(0, 1)}***${tld}`;
};

export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_MAX_SENDS = 5;
