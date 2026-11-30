/**
 * Encryption of an email job's template data while it waits in the queue (AES-256-GCM).
 *
 * The data can contain a password-reset link, an invitation token or a one-time code, so it is
 * never stored in clear. Key: HKDF-SHA256 of CREDENTIAL_ENCRYPTION_KEY (or JWT_SECRET when no
 * credential key is configured), with its own salt/info, so it is independent of the credential
 * cipher's keys. The job id is the AAD: a payload copied onto another job does not decrypt.
 * A job whose payload can't be decrypted (e.g. the secret was changed while it waited) fails
 * with PAYLOAD_UNREADABLE; it is never sent with missing data.
 */
import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import type { EmailData } from './templates/types.js';

export interface EncryptedPayload {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

let cachedKey: Buffer | null = null;
const key = (): Buffer => {
  if (cachedKey) return cachedKey;
  const secret = env.CREDENTIAL_ENCRYPTION_KEY ? Buffer.from(env.CREDENTIAL_ENCRYPTION_KEY, 'base64') : Buffer.from(env.JWT_SECRET, 'utf8');
  cachedKey = Buffer.from(crypto.hkdfSync('sha256', secret, 'insuraa-email-jobs', 'email-payload-v1', 32));
  return cachedKey;
};

export const encryptPayload = (data: EmailData, jobId: string): EncryptedPayload => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(jobId));
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ct.toString('base64') };
};

/** The data, or null when it can't be decrypted. Never throws, never logs the payload. */
export const decryptPayload = (payload: EncryptedPayload | null | undefined, jobId: string): EmailData | null => {
  if (!payload || payload.v !== 1) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(payload.iv, 'base64'));
    decipher.setAAD(Buffer.from(jobId));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const json = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]).toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as EmailData) : null;
  } catch {
    return null;
  }
};
