/**
 * `npm run credentials:rotate [-- --dry-run]`: re-encrypts stored credentials that are still on
 * an older key version with the current CREDENTIAL_ENCRYPTION_KEY (step 3 of the rotation in
 * core/crypto/credentialCipher.ts). Needs CREDENTIAL_ENCRYPTION_KEY_PREVIOUS (+ _VERSION) set
 * to the old key. Works on the platform database only and prints counts, never secrets.
 * Run again until it reports 0 left; then remove the _PREVIOUS variables.
 */
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { getCredentialCipher } from '../core/crypto/credentialKeys.js';
import * as CredentialService from '../modules/platform/credentials/credential.service.js';
import { flag } from './cliArgs.js';

const main = async (): Promise<void> => {
  const dryRun = flag('dry-run');
  const cipher = getCredentialCipher();
  await connectDatabase();

  const before = await CredentialService.countStale(cipher);
  console.log(`Current key version: ${cipher.currentVersion}. Keys loaded for versions: ${cipher.versions.join(', ')}.`);
  console.log(`Credentials on an older key version: ${before}.`);
  if (dryRun || before === 0) return;

  const result = await CredentialService.rotateStale({}, cipher);
  const after = await CredentialService.countStale(cipher);
  console.log(`Re-encrypted: ${result.rotated}. Skipped (changed meanwhile): ${result.skipped}. Failed: ${result.failed}. Left on older versions: ${after}.`);
  if (result.failed > 0) {
    console.log('Some records could not be decrypted: check that the previous key and its version are set correctly.');
    process.exitCode = 1;
  }
};

main()
  .catch((error) => {
    console.error('Credential rotation failed:', (error as Error)?.name ?? 'Error', (error as { code?: string })?.code ?? '');
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
