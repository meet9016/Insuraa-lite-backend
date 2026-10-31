/**
 * Stores and reads encrypted credentials (platform collection `credentials`).
 *
 * - store():  encrypts with the current key and upserts the record for (ownerId, purpose).
 * - reveal(): decrypts in memory for the caller; returns null when no record exists.
 * - remove(): deletes the record (e.g. when a tenant's database user is deleted).
 * - countStale() / rotateStale(): key rotation. Re-encrypts records still on an older key
 *   version, one by one, with a conditional update, so a record changed in the meantime is
 *   skipped instead of overwritten. Used by scripts/rotateCredentials.ts.
 *
 * Plaintext only exists in memory inside these calls and in reveal()'s return value. Nothing
 * here logs. Every method takes an optional cipher (defaults to the one built from the
 * environment) so tests can use explicit keys. Not exposed through any HTTP route.
 */
import { CredentialCipher, CredentialContext } from '../../../core/crypto/credentialCipher.js';
import { getCredentialCipher } from '../../../core/crypto/credentialKeys.js';
import { Credential, ICredential } from './credential.model.js';

export interface RotationResult {
  /** Records found on an old key version. */
  stale: number;
  rotated: number;
  /** Changed by someone else during rotation; picked up by the next run. */
  skipped: number;
  /** Could not be decrypted (for example no key for their version). Counts only, no details. */
  failed: number;
}

const toEncrypted = (doc: Pick<ICredential, 'keyVersion' | 'iv' | 'tag' | 'ciphertext'>) => ({
  keyVersion: doc.keyVersion,
  iv: doc.iv,
  tag: doc.tag,
  ciphertext: doc.ciphertext,
});

export class CredentialService {
  /** Encrypts and saves the secret for this owner and purpose, replacing any previous one. */
  static async store(context: CredentialContext, plaintext: string, cipher: CredentialCipher = getCredentialCipher()) {
    const encrypted = cipher.encrypt(plaintext, context);
    const doc = await Credential.findOneAndUpdate(
      { ownerId: context.ownerId, purpose: context.purpose },
      { $set: { ...encrypted, rotatedAt: null }, $setOnInsert: { ownerId: context.ownerId, purpose: context.purpose } },
      { upsert: true, returnDocument: 'after', runValidators: true }
    ).lean();
    return { id: doc!._id, keyVersion: doc!.keyVersion };
  }

  /** Decrypts the secret for this owner and purpose, or returns null when there is none. */
  static async reveal(context: CredentialContext, cipher: CredentialCipher = getCredentialCipher()): Promise<string | null> {
    const doc = await Credential.findOne({ ownerId: context.ownerId, purpose: context.purpose }).lean();
    if (!doc) return null;
    return cipher.decrypt(toEncrypted(doc), context);
  }

  static async remove(context: CredentialContext): Promise<boolean> {
    const result = await Credential.deleteOne({ ownerId: context.ownerId, purpose: context.purpose });
    return result.deletedCount === 1;
  }

  static async countStale(cipher: CredentialCipher = getCredentialCipher()): Promise<number> {
    return Credential.countDocuments({ keyVersion: { $ne: cipher.currentVersion } });
  }

  /** Re-encrypts records on older key versions with the current key. Safe to run repeatedly. */
  static async rotateStale(options: { limit?: number } = {}, cipher: CredentialCipher = getCredentialCipher()): Promise<RotationResult> {
    const stale = await Credential.find({ keyVersion: { $ne: cipher.currentVersion } })
      .sort({ _id: 1 })
      .limit(options.limit ?? 1000)
      .lean();
    const result: RotationResult = { stale: stale.length, rotated: 0, skipped: 0, failed: 0 };
    for (const doc of stale) result[await CredentialService.rotateOne(doc, cipher)]++;
    return result;
  }

  /**
   * Re-encrypts one record as it was read. The update only matches if the record still has the
   * same version and ciphertext, so a store() that happened in between is never overwritten.
   */
  static async rotateOne(doc: ICredential, cipher: CredentialCipher = getCredentialCipher()): Promise<'rotated' | 'skipped' | 'failed'> {
    let next;
    try {
      next = cipher.reencrypt(toEncrypted(doc), { ownerId: doc.ownerId, purpose: doc.purpose });
    } catch {
      return 'failed';
    }
    const updated = await Credential.updateOne(
      { _id: doc._id, keyVersion: doc.keyVersion, ciphertext: doc.ciphertext },
      { $set: { ...next, rotatedAt: new Date() } }
    );
    return updated.modifiedCount === 1 ? 'rotated' : 'skipped';
  }
}
