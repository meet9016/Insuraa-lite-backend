/**
 * An agency's connected Google account (storageaccounts): connect, finish (callback), status,
 * disconnect, quota, and the "needs reconnecting" state.
 *
 * Rules (docs/GOOGLE-DRIVE-COMPLIANCE.md):
 * - ONE Google account per agency, and a Google account belongs to ONE agency, ever (unique indexes).
 *   No second account, no rotation: when the Drive is full, new documents stay on the Insuraa server
 *   and the admin is told; Insuraa never moves on to another account.
 * - Connecting someone else's account to an agency is refused: the connection must be finished in the
 *   browser that started it (cookie), by a member who still has storage.manage, within 10 minutes.
 * - Reconnecting the same Google account re-uses its record, so documents already in that Drive open
 *   again. A different Google account needs a disconnect first.
 * - Disconnect: Google's token is revoked (best effort), the encrypted refresh token is deleted and
 *   copies not yet made are cancelled (those documents simply stay on the server). Files already in
 *   the agency's Drive stay there, untouched; Insuraa opens them again after the same account is
 *   reconnected.
 * Every call needs the compliance gate open (driveRuntime.ts), except status() and disconnect().
 */
import { Types } from 'mongoose';
import { getTenantId } from '../../../core/context/requestContext.js';
import * as AuditService from '../audit/audit.service.js';
import { Membership } from '../memberships/membership.model.js';
import { effectivePermissions } from '../memberships/permissions.js';
import { Tenant, ITenant } from '../tenants/tenant.model.js';
import { ACCESS_STATES } from '../tenants/tenantLifecycle.js';
import { currentState } from '../tenants/tenantLifecycle.service.js';
import { driveAuditEntry, DriveAuditInput } from './googleDrive/driveAudit.js';
import { DriveError } from './googleDrive/driveErrors.js';
import { finishConnect as finishOAuth, revokeToken, startConnect as startOAuth } from './googleDrive/driveOAuth.js';
import { quotaWarningLevel } from './googleDrive/driveProvider.js';
import { deleteRefreshToken, loadRefreshToken, saveRefreshToken } from './googleDrive/driveTokens.js';
import { IStorageAccount } from './googleDrive/storageSchemas.js';
import { accountRef, driveBlockedReason, driveCallsAllowed, driveFetch, driveGate, driveProvider, forgetAccessTokens, oauthClient } from './driveRuntime.js';
import { documentTotals, SYNC_TARGETS } from './driveDocuments.js';
import { DbOAuthStateStore } from './oauthStateStore.js';
import { StorageAccount, StorageFolder } from './storageModels.js';

const states = new DbOAuthStateStore();

export const audit = (input: DriveAuditInput) => AuditService.record(driveAuditEntry(input)).catch(() => undefined);

/** The agency's current account (connected or needing reconnection), or null. */
export const activeAccount = (tenantId: Types.ObjectId | string) => StorageAccount.findOne({ tenantId: new Types.ObjectId(String(tenantId)), active: true }).lean();

const requireTenant = () => {
  const tenantId = getTenantId();
  if (!tenantId) throw new DriveError('DRIVE_TENANT_MISMATCH', 'No organization selected.');
  return tenantId;
};

const percent = (q: IStorageAccount['quota']) => (q.limit ? Math.round((q.usage / q.limit) * 1000) / 10 : null);

/** What the settings page shows. Never a token, a Drive file id or a folder id. */
export const status = async () => {
  const tenantId = requireTenant();
  const account = await activeAccount(tenantId);
  const blockedReason = driveBlockedReason();
  const documents = await documentTotals();
  return {
    mode: driveGate().mode,
    available: blockedReason === null,
    blockedReason,
    account: account
      ? {
          email: account.email,
          status: account.status,
          connectedAt: account.connectedAt,
          quota: { ...account.quota, percentUsed: percent(account.quota) },
          storageFull: account.lastError?.code === 'DRIVE_STORAGE_FULL',
          lastError: account.lastError ?? null,
          warningLevel: account.lastWarningLevel ?? null,
        }
      : null,
    documents,
  };
};

/** Step 1: Google's consent URL and the browser value for the callback cookie. */
export const startConnect = async (userId: Types.ObjectId) => {
  const tenantId = requireTenant();
  const blocked = driveBlockedReason();
  if (blocked) throw new DriveError(blocked, blocked === 'DRIVE_MISCONFIGURED' ? 'Google Drive is not configured on this server.' : 'Google Drive storage is not available yet.');
  const result = await startOAuth({ gate: driveGate(), client: oauthClient()!, states }, { tenantId: tenantId.toString(), userId: userId.toString() });
  await audit({ action: 'storage.account_connect_started', tenantId: tenantId.toString(), userId: userId.toString() });
  return result;
};

const tenantUsable = (tenant: ITenant | null) => !!tenant && ACCESS_STATES.includes(currentState(tenant));

const stillAllowed = async (tenantId: string, userId: string) => {
  const m = await Membership.findOne({ tenantId: new Types.ObjectId(tenantId), userId: new Types.ObjectId(userId) }).lean();
  return !!m && m.status === 'active' && effectivePermissions(m.role, m.permissionGrants, m.permissionDenials).includes('storage.manage');
};

export type ConnectOutcome = { ok: true; tenantId: string } | { ok: false; code: string; tenantId: string | null };

/**
 * Step 2 (Google's redirect; no Insuraa session on this request). The tenant and the admin come
 * from the stored state, never from the request. The refresh token is encrypted at once.
 */
export const finishConnect = async (query: { state?: unknown; code?: unknown; error?: unknown }, browser: unknown): Promise<ConnectOutcome> => {
  if (!driveCallsAllowed() || !oauthClient()) return { ok: false, code: 'DRIVE_DISABLED', tenantId: null };
  let result: Awaited<ReturnType<typeof finishOAuth>>;
  try {
    result = await finishOAuth({ gate: driveGate(), client: oauthClient()!, states, fetchImpl: driveFetch() }, query, browser);
  } catch (error) {
    return { ok: false, code: error instanceof DriveError ? error.code : 'DRIVE_OAUTH_FAILED', tenantId: null };
  }
  const { tenantId, connectedBy, googleUserId, email, refreshToken } = result;
  const refuse = async (code: string, revoke: boolean) => {
    // Revoking is only right when the grant is not used by any agency (it is per Google user + app).
    if (revoke) await revokeToken({ gate: driveGate(), client: oauthClient()!, fetchImpl: driveFetch() }, refreshToken).catch(() => false);
    await audit({ action: 'storage.account_connect_refused', tenantId, userId: connectedBy, code });
    return { ok: false as const, code, tenantId };
  };

  const tenant = (await Tenant.findById(tenantId).lean()) as ITenant | null;
  if (!tenantUsable(tenant)) return refuse('DRIVE_TENANT_UNAVAILABLE', true);
  if (!(await stillAllowed(tenantId, connectedBy))) return refuse('DRIVE_NOT_ALLOWED', true);

  const owner = await StorageAccount.findOne({ googleUserId }).lean();
  if (owner && owner.tenantId.toString() !== tenantId) return refuse('DRIVE_ACCOUNT_IN_USE', false);
  const current = await activeAccount(tenantId);
  if (current && current.googleUserId !== googleUserId) return refuse('DRIVE_ONE_ACCOUNT_ONLY', true);

  const now = new Date();
  let account: IStorageAccount;
  try {
    if (owner) {
      // The same Google account again (reconnect, or after a disconnect): same record, so the
      // documents it holds open again. Status and active change together (storageSchemas.ts).
      account = (await StorageAccount.findOneAndUpdate(
        { _id: owner._id, tenantId: new Types.ObjectId(tenantId) },
        { $set: { status: 'connected', active: true, email, connectedBy: new Types.ObjectId(connectedBy), connectedAt: now, disconnectedAt: null, lastError: null } },
        { returnDocument: 'after', runValidators: true }
      ).lean())!;
    } else {
      account = (await StorageAccount.create({ tenantId: new Types.ObjectId(tenantId), provider: 'google_drive', googleUserId, email, status: 'connected', active: true, rootFolderId: null, connectedBy: new Types.ObjectId(connectedBy), connectedAt: now })).toObject();
    }
  } catch (error) {
    // Another connection finished first (one active account per agency / per Google account).
    if ((error as { code?: number }).code === 11000) return refuse('DRIVE_ONE_ACCOUNT_ONLY', false);
    throw error;
  }
  try {
    await saveRefreshToken(tenantId, account._id.toString(), refreshToken);
  } catch (error) {
    await StorageAccount.updateOne({ _id: account._id }, { $set: { status: 'disconnected', active: false, disconnectedAt: new Date() } });
    throw error;
  }
  forgetAccessTokens(tenantId, account._id.toString());
  await audit({ action: 'storage.account_connected', tenantId, userId: connectedBy, storageAccountId: account._id.toString() });
  return { ok: true, tenantId };
};

/** Disconnect (works whatever the gate says, so an agency can always stop using Drive). */
export const disconnect = async (userId: Types.ObjectId) => {
  const tenantId = requireTenant();
  const account = await activeAccount(tenantId);
  if (!account) throw new DriveError('DRIVE_ACCOUNT_NOT_CONNECTED', 'No Google account is connected.');
  const accountId = account._id.toString();
  const token = await loadRefreshToken(tenantId.toString(), accountId).catch(() => null);
  if (token && driveCallsAllowed() && oauthClient()) await revokeToken({ gate: driveGate(), client: oauthClient()!, fetchImpl: driveFetch() }, token).catch(() => false);
  await deleteRefreshToken(tenantId.toString(), accountId);
  forgetAccessTokens(tenantId.toString(), accountId);
  await StorageAccount.updateOne({ _id: account._id, tenantId }, { $set: { status: 'disconnected', active: false, disconnectedAt: new Date() } });
  for (const t of SYNC_TARGETS) await t.cancelAll();
  await audit({ action: 'storage.account_disconnected', tenantId: tenantId.toString(), userId: userId.toString(), storageAccountId: accountId });
};

/** Google said the refresh token no longer works (revoked by the user, password change, ...). */
export const markNeedsReconnect = async (account: Pick<IStorageAccount, '_id' | 'tenantId' | 'status'>) => {
  forgetAccessTokens(account.tenantId.toString(), account._id.toString());
  const r = await StorageAccount.updateOne({ _id: account._id, tenantId: account.tenantId, status: 'connected' }, { $set: { status: 'needs_reconnect', active: true, lastError: { code: 'DRIVE_ACCESS_REVOKED', at: new Date() } } });
  if (r.modifiedCount === 1) await audit({ action: 'storage.account_revoked', tenantId: account.tenantId.toString(), storageAccountId: account._id.toString(), code: 'DRIVE_ACCESS_REVOKED' });
};

export const recordAccountError = async (account: Pick<IStorageAccount, '_id' | 'tenantId'>, code: string) => {
  await StorageAccount.updateOne({ _id: account._id, tenantId: account.tenantId }, { $set: { lastError: { code, at: new Date() } } });
};

/**
 * Reads the Drive's storage use and records it (with a warning once per level: 70/80/90/95 %).
 * A storage-full state is cleared when there is room again.
 */
export const refreshQuota = async (account: IStorageAccount) => {
  const ref = accountRef(account);
  try {
    const q = await driveProvider().health(ref);
    const level = quotaWarningLevel(q.percentUsed);
    const set: Record<string, unknown> = { quota: { limit: q.limit, usage: q.usage, usageInDrive: q.usageInDrive, checkedAt: new Date() }, lastWarningLevel: level };
    const roomLeft = q.limit === null || q.usage < q.limit;
    if (roomLeft && account.lastError?.code === 'DRIVE_STORAGE_FULL') set.lastError = null;
    if (account.lastError?.code === 'DRIVE_ACCESS_REVOKED') set.lastError = null;
    await StorageAccount.updateOne({ _id: account._id, tenantId: account.tenantId }, { $set: set });
    // Space again (the agency freed some or bought more): the copies waiting for it go on now, not an hour later.
    if (roomLeft && account.lastError?.code === 'DRIVE_STORAGE_FULL') {
      const now = new Date();
      for (const t of SYNC_TARGETS) await t.resumeAfterFull(now);
    }
    if (level !== null && level !== account.lastWarningLevel && (account.lastWarningLevel === null || level > account.lastWarningLevel)) {
      await audit({ action: 'storage.quota_warning', tenantId: account.tenantId.toString(), storageAccountId: account._id.toString(), level });
    }
    return q;
  } catch (error) {
    if (error instanceof DriveError && error.code === 'DRIVE_ACCESS_REVOKED') await markNeedsReconnect(account);
    throw error;
  }
};

/** Settings page "Check now": refresh the quota of the current tenant's account. */
export const refreshMine = async () => {
  const tenantId = requireTenant();
  const account = await activeAccount(tenantId);
  if (!account) throw new DriveError('DRIVE_ACCOUNT_NOT_CONNECTED', 'No Google account is connected.');
  if (account.status !== 'connected') throw new DriveError('DRIVE_ACCESS_REVOKED', 'The Google account must be reconnected.');
  await refreshQuota(account);
  return status();
};

/** Copies that failed for good are queued again (settings page "Try again"). */
export const retryFailed = async (userId: Types.ObjectId) => {
  const tenantId = requireTenant();
  const now = new Date();
  let n = 0;
  for (const t of SYNC_TARGETS) n += await t.retryFailed(now);
  await audit({ action: 'storage.retry_requested', tenantId: tenantId.toString(), userId: userId.toString(), count: n });
  return { queued: n };
};

/** Tenant deletion: the Google grant is revoked and the agency's Drive records removed (files stay in its Drive). */
export const removeTenantStorage = async (tenantId: Types.ObjectId) => {
  for (const account of await StorageAccount.find({ tenantId }).lean()) {
    const token = await loadRefreshToken(tenantId.toString(), account._id.toString()).catch(() => null);
    if (token && driveCallsAllowed() && oauthClient()) await revokeToken({ gate: driveGate(), client: oauthClient()!, fetchImpl: driveFetch() }, token).catch(() => false);
    await deleteRefreshToken(tenantId.toString(), account._id.toString()).catch(() => undefined);
    forgetAccessTokens(tenantId.toString(), account._id.toString());
  }
  await StorageFolder.deleteMany({ tenantId });
  await StorageAccount.deleteMany({ tenantId });
};
