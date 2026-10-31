import crypto from 'crypto';
import { env } from '../config/env.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;

/**
 * Derives a 32-byte key from the configured ENCRYPTION_SECRET
 */
const getKey = (): Buffer => {
  return crypto.createHash('sha256').update(env.ENCRYPTION_SECRET).digest();
};

/**
 * Encrypt sensitive plain text using AES-256-GCM
 */
export const encrypt = (plainText: string): string => {
  if (!plainText) return '';
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);

  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  // Format: iv:tag:encryptedData (all hex)
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
};

/**
 * Decrypt AES-256-GCM encrypted string
 */
export const decrypt = (cipherText: string): string => {
  if (!cipherText) return '';
  const parts = cipherText.split(':');
  if (parts.length !== 3) {
    // If not encrypted in this format, return as-is (graceful fallback)
    return cipherText;
  }

  const [ivHex, tagHex, encryptedHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const encrypted = Buffer.from(encryptedHex, 'hex');

  const decipher = crypto.createDecipheriv(ALGORITHM, getKey(), iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
};

/**
 * Generate a strong, secure password for MongoDB database user
 * (16 chars: uppercase, lowercase, numbers, safe special chars)
 */
export const generateSecureDbPassword = (length = 18): string => {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#%*_-';
  let password = '';
  const randomBytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    password += chars[randomBytes[i] % chars.length];
  }
  return password;
};

/**
 * Generate a sanitized, unique tenant identifier
 */
export const generateTenantSlug = (name: string): string => {
  const cleanName = name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .substring(0, 12);
  const randomSuffix = crypto.randomBytes(4).toString('hex');
  return `${cleanName || 'tenant'}_${randomSuffix}`;
};

