/**
 * The running Google Drive storage: gate, OAuth client settings, one Drive client per connected
 * account and the provider, built from the environment (driveConfig.ts).
 *
 * - Access tokens are kept in memory only, one RefreshingTokenSource per tenant + account; they are
 *   dropped when the account is disconnected or reconnected.
 * - The refresh token is read from the encrypted credential store each time a new access token is
 *   needed (driveTokens.ts); it never leaves this process.
 * - Documents read from Drive are kept briefly in this process's memory (documentCache.ts, sizes
 *   and times from DOCUMENT_CACHE_* / DRIVE_VERIFY_TTL_SECONDS); an account's entries are dropped
 *   together with its access token.
 * - Tests replace fetch (a fake Google) and the retry timing with setDriveTestHooks().
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { createDriveCaches, DriveCaches, forgetAccount } from './documentCache.js';
import { DriveClient, DriveClientOptions } from './googleDrive/driveClient.js';
import { driveGateFromEnv, oauthClientFromEnv } from './googleDrive/driveConfig.js';
import { DriveError } from './googleDrive/driveErrors.js';
import { DriveGate } from './googleDrive/driveGate.js';
import { OAuthClientConfig, RefreshingTokenSource } from './googleDrive/driveOAuth.js';
import { DriveAccountRef, FolderStore, GoogleDriveProvider } from './googleDrive/driveProvider.js';
import { loadRefreshToken } from './googleDrive/driveTokens.js';
import { IStorageAccount } from './googleDrive/storageSchemas.js';
import { StorageFolder } from './storageModels.js';

interface TestHooks {
  fetchImpl?: typeof fetch;
  client?: Partial<Pick<DriveClientOptions, 'maxRetries' | 'retryBaseMs' | 'sleep' | 'timeoutMs'>>;
  gate?: DriveGate;
  oauth?: OAuthClientConfig | null;
  /** Cache sizes and times instead of the environment's (0 turns a cache off). */
  cache?: { maxBytes: number; maxItemBytes: number; ttlMs: number; verifyTtlMs: number };
}
let hooks: TestHooks = {};
let gate: DriveGate | null = null;
const tokenSources = new Map<string, RefreshingTokenSource>();
let caches: DriveCaches | null = null;

/** This process's Drive document caches (documentCache.ts). */
export const driveCaches = (): DriveCaches =>
  (caches ??= createDriveCaches(
    hooks.cache ?? {
      maxBytes: env.DOCUMENT_CACHE_MB * 1024 * 1024,
      maxItemBytes: env.DOCUMENT_CACHE_MAX_FILE_MB * 1024 * 1024,
      ttlMs: env.DOCUMENT_CACHE_TTL_SECONDS * 1000,
      verifyTtlMs: env.DRIVE_VERIFY_TTL_SECONDS * 1000,
    }
  ));

/** Tests only: a fake Google, fast retries, an explicit gate or OAuth client. */
export const setDriveTestHooks = (next: TestHooks) => {
  hooks = next;
  gate = null;
  tokenSources.clear();
  caches = null;
};

export const driveGate = (): DriveGate => hooks.gate ?? (gate ??= driveGateFromEnv());
export const oauthClient = (): OAuthClientConfig | null => (hooks.oauth !== undefined ? hooks.oauth : oauthClientFromEnv());
export const driveFetch = (): typeof fetch => hooks.fetchImpl ?? fetch;

/** True when Drive calls may be made right now (mock mode, or live after approval AND the code change). */
export const driveCallsAllowed = (): boolean => {
  try {
    return driveGate().callsAllowed;
  } catch {
    return false;
  }
};

/** Why Drive cannot be used, or null when it can. */
export const driveBlockedReason = (): 'DRIVE_DISABLED' | 'DRIVE_COMPLIANCE_PENDING' | 'DRIVE_MISCONFIGURED' | null => {
  try {
    driveGate().assertCallsAllowed();
  } catch (error) {
    const code = (error as DriveError).code;
    return code === 'DRIVE_DISABLED' || code === 'DRIVE_COMPLIANCE_PENDING' ? code : 'DRIVE_MISCONFIGURED';
  }
  return oauthClient() ? null : 'DRIVE_MISCONFIGURED';
};

export const accountRef = (a: Pick<IStorageAccount, '_id' | 'tenantId' | 'status' | 'rootFolderId'>): DriveAccountRef => ({
  _id: a._id.toString(),
  tenantId: a.tenantId.toString(),
  status: a.status,
  rootFolderId: a.rootFolderId ?? null,
});

const tokenSource = (account: DriveAccountRef) => {
  const key = `${account.tenantId}:${account._id}`;
  let source = tokenSources.get(key);
  if (!source) {
    const client = oauthClient();
    if (!client) throw new DriveError('DRIVE_MISCONFIGURED', 'The Google sign-in client is not configured.');
    source = new RefreshingTokenSource({
      gate: driveGate(),
      client,
      fetchImpl: driveFetch(),
      loadRefreshToken: async () => {
        const token = await loadRefreshToken(account.tenantId, account._id);
        if (!token) throw new DriveError('DRIVE_ACCOUNT_NOT_CONNECTED', 'The Google account is not connected.');
        return token;
      },
    });
    tokenSources.set(key, source);
  }
  return source;
};

/** Forget the in-memory access token and kept documents of an account (disconnect, reconnect, revoked). */
export const forgetAccessTokens = (tenantId: string, accountId: string) => {
  tokenSources.delete(`${tenantId}:${accountId}`);
  if (caches) forgetAccount(caches, tenantId, accountId);
};

export const clientFor = (account: DriveAccountRef): DriveClient =>
  new DriveClient({ gate: driveGate(), tokens: tokenSource(account), fetchImpl: driveFetch(), ...hooks.client });

/** Folder ids by logical key in `storagefolders`; a race between two uploads keeps the first folder. */
export const dbFolderStore: FolderStore = {
  async find(accountId, key) {
    const row = await StorageFolder.findOne({ accountId: new Types.ObjectId(accountId), key }).select('folderId').lean();
    return row?.folderId ?? null;
  },
  async save(accountId, key, folderId) {
    const tenantId = getTenantId();
    if (!tenantId) throw new DriveError('DRIVE_TENANT_MISMATCH', 'No organization in context.');
    try {
      await StorageFolder.create({ tenantId, accountId: new Types.ObjectId(accountId), key, folderId });
      return folderId;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const row = await StorageFolder.findOne({ accountId: new Types.ObjectId(accountId), key }).select('folderId').lean();
      if (!row) throw error;
      return row.folderId;
    }
  },
};

export const driveProvider = () =>
  new GoogleDriveProvider({ client: clientFor, folders: dbFolderStore, currentTenantId: () => getTenantId()?.toString() ?? null, caches: driveCaches() });
