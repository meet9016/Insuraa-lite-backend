/**
 * Errors of the Google Drive storage provider. Messages are fixed text for people; they never
 * contain a token, an authorization code, a client secret, a file's content or a Drive file id.
 *
 * retryable: a later attempt may succeed (network, 429, 5xx, Drive rate limits).
 * Not retryable: the account needs attention (revoked, full) or the request is wrong.
 */
export type DriveErrorCode =
  | 'DRIVE_DISABLED'
  | 'DRIVE_COMPLIANCE_PENDING'
  | 'DRIVE_MISCONFIGURED'
  | 'DRIVE_FORBIDDEN_OPERATION'
  | 'DRIVE_DOCUMENT_CLASS_NOT_ALLOWED'
  | 'DRIVE_TENANT_MISMATCH'
  | 'DRIVE_ACCOUNT_NOT_CONNECTED'
  | 'DRIVE_ACCESS_REVOKED'
  | 'DRIVE_ACCESS_DENIED'
  | 'DRIVE_STORAGE_FULL'
  | 'DRIVE_FILE_MISSING'
  | 'DRIVE_CHECKSUM_MISMATCH'
  | 'DRIVE_RATE_LIMITED'
  | 'DRIVE_UNAVAILABLE'
  | 'DRIVE_TIMEOUT'
  | 'DRIVE_NETWORK'
  | 'DRIVE_INVALID_RESPONSE'
  | 'DRIVE_BAD_REQUEST'
  | 'DRIVE_OAUTH_STATE_INVALID'
  | 'DRIVE_OAUTH_FAILED';

export class DriveError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(readonly code: DriveErrorCode, message: string, opts: { retryable?: boolean; status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'DriveError';
    this.retryable = opts.retryable ?? false;
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

/** Google's error body: { error: { code, message, errors: [{ reason }] } } (Drive) or { error: 'invalid_grant' } (OAuth). */
export const googleReason = (body: unknown): string | undefined => {
  if (!body || typeof body !== 'object') return undefined;
  const err = (body as { error?: unknown }).error;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const errors = (err as { errors?: { reason?: unknown }[] }).errors;
    const reason = Array.isArray(errors) ? errors[0]?.reason : undefined;
    if (typeof reason === 'string') return reason;
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'string') return status;
  }
  return undefined;
};

const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'sharingRateLimitExceeded', 'RESOURCE_EXHAUSTED']);
const FULL_REASONS = new Set(['storageQuotaExceeded', 'quotaExceeded', 'teamDriveFileLimitExceeded']);

/** Turns a failed Drive API response into a DriveError (retry decision included). */
export const classifyDriveResponse = (status: number, body: unknown, retryAfterHeader?: string | null): DriveError => {
  const reason = googleReason(body);
  const seconds = Number(retryAfterHeader);
  const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : undefined;
  if (status === 401) return new DriveError('DRIVE_ACCESS_DENIED', 'Google did not accept the access token.', { status });
  if (status === 403 && reason && FULL_REASONS.has(reason)) return new DriveError('DRIVE_STORAGE_FULL', "The Google account's storage is full.", { status });
  if ((status === 403 || status === 429) && (status === 429 || (reason && RATE_REASONS.has(reason)))) return new DriveError('DRIVE_RATE_LIMITED', 'Google Drive asked to slow down.', { status, retryable: true, retryAfterMs });
  if (status === 403) return new DriveError('DRIVE_ACCESS_DENIED', 'Google Drive refused access to this file or folder.', { status });
  if (status === 404) return new DriveError('DRIVE_FILE_MISSING', 'The file is no longer in Google Drive (removed or moved out of reach).', { status });
  if (status === 408) return new DriveError('DRIVE_TIMEOUT', 'Google Drive did not answer in time.', { status, retryable: true });
  if (status >= 500) return new DriveError('DRIVE_UNAVAILABLE', 'Google Drive is temporarily unavailable.', { status, retryable: true, retryAfterMs });
  return new DriveError('DRIVE_BAD_REQUEST', 'Google Drive refused the request.', { status });
};

/** Exponential backoff with full jitter: random(0, min(cap, base * 2^attempt)), or Retry-After when given. */
export const backoffMs = (attempt: number, baseMs: number, capMs = 32_000, random: () => number = Math.random, retryAfterMs?: number): number =>
  retryAfterMs !== undefined ? retryAfterMs : Math.floor(random() * Math.min(capMs, baseMs * 2 ** attempt));
