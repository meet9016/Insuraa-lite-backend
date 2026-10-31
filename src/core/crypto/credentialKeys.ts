/**
 * Builds the shared CredentialCipher from the validated environment (config/env.ts):
 * CREDENTIAL_ENCRYPTION_KEY + CREDENTIAL_ENCRYPTION_KEY_VERSION, plus
 * CREDENTIAL_ENCRYPTION_KEY_PREVIOUS + _PREVIOUS_VERSION while a key rotation is in progress.
 * Throws NOT_CONFIGURED when no key is set, so credentials are never stored unencrypted.
 * The cipher is created once and reused; keys are never logged.
 */
import { env } from '../../config/env.js';
import { CredentialCipher, CredentialCryptoError } from './credentialCipher.js';

let shared: CredentialCipher | undefined;

export const getCredentialCipher = (): CredentialCipher => {
  if (shared) return shared;
  if (!env.CREDENTIAL_ENCRYPTION_KEY) {
    throw new CredentialCryptoError('NOT_CONFIGURED', 'CREDENTIAL_ENCRYPTION_KEY is not set.');
  }
  const previous =
    env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS && env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION
      ? [{ version: env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS_VERSION, keyBase64: env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS }]
      : [];
  shared = new CredentialCipher({ version: env.CREDENTIAL_ENCRYPTION_KEY_VERSION, keyBase64: env.CREDENTIAL_ENCRYPTION_KEY }, previous);
  return shared;
};
