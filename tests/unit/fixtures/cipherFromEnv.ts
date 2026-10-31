/**
 * Test fixture run in a child process by tests/unit/credentialStore.test.ts.
 * Builds the shared cipher from whatever environment the parent passed and prints only the
 * outcome code (never a key). Never run by hand.
 */
import { getCredentialCipher } from '../../../src/core/crypto/credentialKeys.js';

try {
  const cipher = getCredentialCipher();
  console.log(`BUILT version=${cipher.currentVersion}`);
} catch (error) {
  console.log(`CODE=${(error as { code?: string }).code}`);
}
