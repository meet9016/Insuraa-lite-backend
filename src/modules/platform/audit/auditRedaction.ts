/**
 * Cleans audit-log metadata before it is stored (used by auditLog.model.ts on every save).
 *
 * Redacts, replacing the value with "[REDACTED]":
 * - any field whose name suggests a secret (password, secret, token, key, credential,
 *   authorization, cookie, session, uri/url, connection string, ciphertext, iv, tag)
 * - any text that looks like a MongoDB connection string, a JWT, a Bearer token, an Atlas
 *   service-account secret (mdb_sa_sk_...) or a long base64/hex blob (keys, tokens)
 * Also limits size: nesting depth 4, 50 keys per object, 50 array items, 500 characters per
 * string. Unsupported values (functions, Buffers, class instances) are dropped to a type label.
 * Returns the cleaned copy and whether anything was redacted; the input is not modified.
 */
import { Types } from 'mongoose';

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY = /(pass(word|wd)?|pwd|secret|token|verifier|api[_-]?key|private[_-]?key|encryption[_-]?key|^key$|credential|authorization|cookie|session|uri$|url$|connection|ciphertext|^iv$|^tag$|salt|hash)/i;

const SENSITIVE_VALUE = [
  /mongodb(\+srv)?:\/\//i,
  /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/, // JWT
  /\bbearer\s+\S+/i,
  /mdb_sa_sk_/i,
  /\bya29\.[\w-]{10,}/, // Google OAuth access token
  /(^|[^\w/])1\/\/[\w-]{20,}/, // Google OAuth refresh token
  /(^|[^\w/])4\/[\w-]{20,}/, // Google OAuth authorization code
  /\bGOCSPX-[\w-]{10,}/, // Google OAuth client secret
  /^[A-Za-z0-9+/_-]{40,}={0,2}$/, // long base64 / base64url / hex: keys, tokens, ciphertext
];

const MAX_DEPTH = 4;
const MAX_KEYS = 50;
const MAX_ITEMS = 50;
const MAX_STRING = 500;

export interface SanitizedMetadata {
  metadata: Record<string, unknown>;
  redacted: boolean;
}

export const sanitizeAuditMetadata = (input: unknown): SanitizedMetadata => {
  let redacted = false;

  const clean = (value: unknown, depth: number): unknown => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' || typeof value === 'boolean') return Number.isFinite(value as number) || typeof value === 'boolean' ? value : null;
    if (typeof value === 'string') {
      if (SENSITIVE_VALUE.some((rx) => rx.test(value))) {
        redacted = true;
        return REDACTED;
      }
      return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
    }
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Types.ObjectId) return value.toString();
    if (depth >= MAX_DEPTH) return '[TRUNCATED]';
    if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => clean(item, depth + 1));
    if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value as Record<string, unknown>).slice(0, MAX_KEYS)) {
        const safeKey = key.replace(/^\$+/, '_').replace(/\./g, '_').slice(0, 64);
        if (SENSITIVE_KEY.test(key)) {
          redacted = true;
          out[safeKey] = REDACTED;
        } else {
          out[safeKey] = clean(inner, depth + 1);
        }
      }
      return out;
    }
    return `[${typeof value === 'object' ? 'object' : typeof value}]`;
  };

  const result = clean(input ?? {}, 0);
  const metadata = result && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, unknown>) : { value: result };
  return { metadata, redacted };
};
