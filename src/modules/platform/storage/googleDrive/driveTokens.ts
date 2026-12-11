/**
 * A connected Google account's refresh token, kept only in the existing encrypted `credentials`
 * collection (AES-256-GCM, credentialCipher.ts), purpose 'google-drive-refresh-token', owner
 * `<tenantId>:<storageAccountId>`. The AAD therefore binds the ciphertext to one tenant AND one
 * account: copied onto another tenant or account, it cannot be decrypted.
 *
 * Never stored in the storage account record, never returned by an API, never logged or audited.
 * Access tokens are never stored at all (memory only, RefreshingTokenSource).
 */
import { CredentialContext } from '../../../../core/crypto/credentialCipher.js';

const ID = /^[a-f0-9]{24}$/;

/** The credential owner/purpose of one tenant's one storage account. */
export const driveTokenContext = (tenantId: string, storageAccountId: string): CredentialContext => {
  if (!ID.test(tenantId) || !ID.test(storageAccountId)) throw new Error('Invalid tenant or storage account id.');
  return { ownerId: `${tenantId}:${storageAccountId}`, purpose: 'google-drive-refresh-token' };
};

/** Saves (replaces) the refresh token. Loaded lazily so this module needs no configuration. */
export const saveRefreshToken = async (tenantId: string, storageAccountId: string, refreshToken: string) => {
  const { store } = await import('../../credentials/credential.service.js');
  await store(driveTokenContext(tenantId, storageAccountId), refreshToken);
};

/** The refresh token, or null when the account was disconnected. */
export const loadRefreshToken = async (tenantId: string, storageAccountId: string): Promise<string | null> => {
  const { reveal } = await import('../../credentials/credential.service.js');
  return reveal(driveTokenContext(tenantId, storageAccountId));
};

/** Disconnect: the credential is deleted (after revoking at Google, best effort). */
export const deleteRefreshToken = async (tenantId: string, storageAccountId: string) => {
  const { remove } = await import('../../credentials/credential.service.js');
  return remove(driveTokenContext(tenantId, storageAccountId));
};
