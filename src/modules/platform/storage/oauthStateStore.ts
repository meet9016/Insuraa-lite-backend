/**
 * Pending Google connections in the platform collection `oauthstates` (driveOAuth.ts OAuthStateStore).
 * - Only the SHA-256 of the state is stored; the state itself is only in Google's redirect.
 * - The PKCE verifier is encrypted (AES-256-GCM, purpose google-drive-oauth-verifier, bound to the state hash).
 * - take() removes the record atomically (findOneAndDelete): a state works once, even with two
 *   callbacks at the same moment. MongoDB's TTL index removes unused ones after expiry.
 */
import { Types } from 'mongoose';
import { CredentialContext } from '../../../core/crypto/credentialCipher.js';
import { getCredentialCipher } from '../../../core/crypto/credentialKeys.js';
import { OAuthStateRecord, OAuthStateStore } from './googleDrive/driveOAuth.js';
import { OAuthState } from './storageModels.js';

const verifierContext = (stateHash: string): CredentialContext => ({ ownerId: `state:${stateHash}`, purpose: 'google-drive-oauth-verifier' });

export class DbOAuthStateStore implements OAuthStateStore {
  async save(record: OAuthStateRecord): Promise<void> {
    if (!record.browserHash) throw new Error('A browser binding is required.');
    await OAuthState.create({
      stateHash: record.stateHash,
      tenantId: new Types.ObjectId(record.tenantId),
      userId: new Types.ObjectId(record.userId),
      browserHash: record.browserHash,
      verifier: getCredentialCipher().encrypt(record.codeVerifier, verifierContext(record.stateHash)),
      expiresAt: record.expiresAt,
    });
  }

  async take(stateHash: string): Promise<OAuthStateRecord | null> {
    if (!/^[a-f0-9]{64}$/.test(stateHash)) return null;
    const doc = await OAuthState.findOneAndDelete({ stateHash }).lean();
    if (!doc) return null;
    return {
      stateHash: doc.stateHash,
      tenantId: doc.tenantId.toString(),
      userId: doc.userId.toString(),
      browserHash: doc.browserHash,
      codeVerifier: getCredentialCipher().decrypt(doc.verifier, verifierContext(doc.stateHash)),
      expiresAt: doc.expiresAt,
    };
  }
}
