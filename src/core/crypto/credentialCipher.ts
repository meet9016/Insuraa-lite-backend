/**
 * AES-256-GCM encryption for stored credentials (tenant database passwords, Atlas
 * service-account secrets). Used by modules/platform/credentials/credential.service.ts.
 *
 * - Key: exactly 32 bytes, decoded from standard base64. Each key has a version number.
 * - IV: 12 random bytes from crypto.randomBytes for EVERY encryption, never reused.
 * - Tag: the 16-byte GCM authentication tag is stored and required on decrypt; any change
 *   to the ciphertext, IV, tag, key version, owner or purpose makes decryption fail.
 * - AAD binds each ciphertext to its owner (the tenant id, or the Atlas organization record
 *   for organization secrets), its purpose and its key version, so a ciphertext copied onto
 *   another tenant or used for another purpose cannot be decrypted.
 *
 * Key rotation (keys come from the environment via core/crypto/credentialKeys.ts):
 *   1. Set CREDENTIAL_ENCRYPTION_KEY_PREVIOUS / _PREVIOUS_VERSION to the current key and version,
 *      then a new CREDENTIAL_ENCRYPTION_KEY with CREDENTIAL_ENCRYPTION_KEY_VERSION one higher.
 *   2. Restart. New encryptions use the new key; old records still decrypt with the previous one.
 *   3. Run `npm run credentials:rotate` until it reports 0 records left on the old version.
 *   4. Remove the _PREVIOUS variables and restart. A record whose version has no key fails
 *      loudly (UNKNOWN_KEY_VERSION); it is never decrypted with a different key.
 *
 * Errors carry a code and a fixed message only: never the plaintext, key, IV, tag, ciphertext
 * or any connection string. Nothing in this file logs or reads configuration, so it can be
 * tested with explicit keys.
 */
import crypto from 'node:crypto';

export const CREDENTIAL_ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Changing the AAD layout needs a new value here, so old records are recognisable. */
const AAD_FORMAT = 'insuraa-credential-v1';

/**
 * google-drive-refresh-token: a tenant's Google Drive OAuth refresh token (compliance-gated scaffold,
 * modules/platform/storage/googleDrive). ownerId is `<tenantId>:<storageAccountId>`, so the AAD binds
 * the token to one tenant AND one connected account.
 * google-drive-oauth-verifier: the PKCE verifier of a pending Google connection (10 minutes, single
 * use; ownerId `state:<sha256 of the state>`), stored in oauthstates, never in credentials.
 */
export const CREDENTIAL_PURPOSES = ['tenant-db-password', 'atlas-service-account-secret', 'google-drive-refresh-token', 'google-drive-oauth-verifier'] as const;
export type CredentialPurpose = (typeof CREDENTIAL_PURPOSES)[number];

/** Who a credential belongs to and what it is for; part of the AAD. */
export interface CredentialContext {
  /** Tenant id for tenant credentials; Atlas organization record id for organization secrets. */
  ownerId: string;
  purpose: CredentialPurpose;
}

/** What gets stored. Base64 strings; contains no plaintext. */
export interface EncryptedCredential {
  keyVersion: number;
  iv: string;
  tag: string;
  ciphertext: string;
}

export type CredentialCryptoErrorCode = 'INVALID_KEY' | 'INVALID_INPUT' | 'INVALID_FORMAT' | 'UNKNOWN_KEY_VERSION' | 'DECRYPT_FAILED' | 'NOT_CONFIGURED';

export class CredentialCryptoError extends Error {
  constructor(
    readonly code: CredentialCryptoErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'CredentialCryptoError';
  }
}

export interface KeyInput {
  version: number;
  /** Standard base64 of exactly 32 bytes. */
  keyBase64: string;
}

const decodeKey = (input: KeyInput): Buffer => {
  if (!Number.isInteger(input.version) || input.version < 1) throw new CredentialCryptoError('INVALID_KEY', 'Key version must be a whole number of 1 or more.');
  const value = input.keyBase64;
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new CredentialCryptoError('INVALID_KEY', 'Encryption key must be standard base64.');
  const key = Buffer.from(value, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== value) {
    throw new CredentialCryptoError('INVALID_KEY', 'Encryption key must decode to exactly 32 bytes.');
  }
  return key;
};

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const decodeField = (value: unknown, bytes?: number): Buffer => {
  if (typeof value !== 'string' || !BASE64.test(value)) throw new CredentialCryptoError('INVALID_FORMAT', 'Encrypted credential is malformed.');
  const buf = Buffer.from(value, 'base64');
  if (buf.toString('base64') !== value || (bytes !== undefined && buf.length !== bytes) || buf.length === 0) {
    throw new CredentialCryptoError('INVALID_FORMAT', 'Encrypted credential is malformed.');
  }
  return buf;
};

const checkContext = (context: CredentialContext): void => {
  if (!context || typeof context.ownerId !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(context.ownerId)) {
    throw new CredentialCryptoError('INVALID_INPUT', 'Credential owner id is missing or invalid.');
  }
  if (!CREDENTIAL_PURPOSES.includes(context.purpose)) throw new CredentialCryptoError('INVALID_INPUT', 'Credential purpose is invalid.');
};

/** owner and purpose use a restricted alphabet without '|', so fields can't run into each other. */
const buildAad = (context: CredentialContext, keyVersion: number): Buffer =>
  Buffer.from(`${AAD_FORMAT}|${context.purpose}|${context.ownerId}|${keyVersion}`, 'utf8');

/**
 * Holds the current key and, during a rotation, older keys by version.
 * Encrypts only with the current key; decrypts with the key named by the record's version.
 */
export class CredentialCipher {
  private readonly keys = new Map<number, Buffer>();
  readonly currentVersion: number;

  constructor(current: KeyInput, previous: KeyInput[] = []) {
    this.currentVersion = current.version;
    this.keys.set(current.version, decodeKey(current));
    for (const old of previous) {
      if (this.keys.has(old.version)) throw new CredentialCryptoError('INVALID_KEY', 'Each key version may be configured only once.');
      this.keys.set(old.version, decodeKey(old));
    }
  }

  /** Versions this cipher can decrypt. */
  get versions(): number[] {
    return [...this.keys.keys()].sort((a, b) => a - b);
  }

  encrypt(plaintext: string, context: CredentialContext): EncryptedCredential {
    if (typeof plaintext !== 'string' || plaintext.length === 0) throw new CredentialCryptoError('INVALID_INPUT', 'Nothing to encrypt.');
    checkContext(context);
    const key = this.keys.get(this.currentVersion)!;
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(CREDENTIAL_ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(buildAad(context, this.currentVersion));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      keyVersion: this.currentVersion,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }

  decrypt(record: EncryptedCredential, context: CredentialContext): string {
    checkContext(context);
    if (!record || !Number.isInteger(record.keyVersion)) throw new CredentialCryptoError('INVALID_FORMAT', 'Encrypted credential is malformed.');
    const key = this.keys.get(record.keyVersion);
    if (!key) throw new CredentialCryptoError('UNKNOWN_KEY_VERSION', 'No key is configured for this credential version.');
    const iv = decodeField(record.iv, IV_BYTES);
    const tag = decodeField(record.tag, TAG_BYTES);
    const ciphertext = decodeField(record.ciphertext);
    try {
      const decipher = crypto.createDecipheriv(CREDENTIAL_ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(buildAad(context, record.keyVersion));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      // One message for every failure (wrong key, tag, owner, purpose, tampering).
      throw new CredentialCryptoError('DECRYPT_FAILED', 'Credential could not be decrypted.');
    }
  }

  /** True when the record was encrypted with an older key and should be re-encrypted. */
  needsRotation(record: Pick<EncryptedCredential, 'keyVersion'>): boolean {
    return record.keyVersion !== this.currentVersion;
  }

  /** Decrypts with the record's key and encrypts again with the current key (new IV). */
  reencrypt(record: EncryptedCredential, context: CredentialContext): EncryptedCredential {
    return this.encrypt(this.decrypt(record, context), context);
  }
}
