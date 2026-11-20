/**
 * Device sessions and refresh-token rotation.
 *
 * Refresh token format: "<sessionId>.<32 random bytes, base64url>". Only HMAC-SHA256(token, keyed
 * with JWT_REFRESH_SECRET) is stored. On every refresh the token is rotated with an atomic
 * compare-and-set. A token that was already rotated:
 * - within 30 seconds (another tab refreshed at the same moment): accepted, no new token issued,
 *   because the browser already holds the newer cookie;
 * - later: treated as stolen and replayed. The whole session is revoked (REFRESH_REUSE) and the
 *   event is audited.
 * Also: create, revoke one, revoke all (logout everywhere), list a user's active sessions, and
 * isActive() for authenticate.middleware.ts. Nothing here logs or returns token values except the
 * new token handed to the caller to put in the cookie.
 */
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { durationSeconds } from '../../../config/env.schema.js';
import { ApiError } from '../../../core/http/apiError.js';
import * as AuditService from '../audit/audit.service.js';
import { Session, ISession, SessionScope } from './session.model.js';


const hashToken = (token: string): string => crypto.createHmac('sha256', env.JWT_REFRESH_SECRET).update(token).digest('base64url');

const newSecret = (): string => crypto.randomBytes(32).toString('base64url');

export interface SessionMeta {
  userAgent?: string;
  ip?: string;
}

const invalid = () => ApiError.unauthorized('Your session has ended. Please sign in again.', 'REFRESH_INVALID');

export const lifetimeMs = (): number => {
  return durationSeconds(env.JWT_REFRESH_EXPIRES_IN) * 1000;
};

/** Starts a session for a device and returns it with its first refresh token. */
export const create = async (userId: Types.ObjectId, scope: SessionScope, meta: SessionMeta = {}): Promise<{ session: ISession; refreshToken: string }> => {
  const _id = new Types.ObjectId();
  const refreshToken = `${_id.toString()}.${newSecret()}`;
  const session = await Session.create({
    _id,
    userId,
    scope,
    tokenHash: hashToken(refreshToken),
    expiresAt: new Date(Date.now() + lifetimeMs()),
    userAgent: meta.userAgent?.slice(0, 200) ?? null,
    ip: meta.ip?.slice(0, 64) ?? null,
  });
  return { session: session.toObject({ transform: false }) as ISession, refreshToken };
};

/**
 * Validates and rotates a refresh token. Returns the session and a new token, or newToken=null
 * inside the grace window. Throws REFRESH_INVALID or (on replay) REFRESH_REUSED.
 */
export const rotate = async (refreshToken: string | undefined, scope: SessionScope): Promise<{ session: ISession; newToken: string | null }> => {
  if (!refreshToken || typeof refreshToken !== 'string') throw invalid();
  const [sid] = refreshToken.split('.');
  if (!sid || !Types.ObjectId.isValid(sid)) throw invalid();
  const presented = hashToken(refreshToken);
  const now = new Date();

  const nextToken = `${sid}.${newSecret()}`;
  const rotated = await Session.findOneAndUpdate(
    { _id: sid, scope, tokenHash: presented, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { tokenHash: hashToken(nextToken), prevTokenHash: presented, rotatedAt: now, lastUsedAt: now } },
    { returnDocument: 'after' }
  ).lean();
  if (rotated) return { session: rotated, newToken: nextToken };

  const session = await Session.findById(sid).lean();
  if (!session || session.scope !== scope || session.revokedAt || session.expiresAt <= now) throw invalid();

  if (session.prevTokenHash === presented && session.rotatedAt && now.getTime() - session.rotatedAt.getTime() <= env.SESSION_ROTATION_GRACE_MS) {
    // Browsers: the cookie already holds the newer token, so nothing new is issued.
    if (scope !== 'customer') return { session, newToken: null };
    // Mobile app: the response carrying the newer token may have been lost (network drop), so a
    // retry with the previous token inside the grace window rotates again. The grace window still
    // counts from the FIRST rotation (rotatedAt is kept), so replays can't extend it; a replay after
    // it is treated as theft below. The app refreshes one request at a time.
    const regranted = `${sid}.${newSecret()}`;
    const again = await Session.findOneAndUpdate(
      { _id: sid, scope, prevTokenHash: presented, rotatedAt: session.rotatedAt, revokedAt: null, expiresAt: { $gt: now } },
      { $set: { tokenHash: hashToken(regranted), lastUsedAt: now } },
      { returnDocument: 'after' }
    ).lean();
    if (again) return { session: again, newToken: regranted };
    throw invalid();
  }

  // An old token was presented again after the grace window: assume it was stolen.
  await revoke(session._id, session.userId, 'REFRESH_REUSE');
  await AuditService.record({
    actor: { kind: 'system', id: 'session-guard' },
    action: 'auth.session.refresh_reuse_detected',
    resourceType: 'Session',
    resourceId: session._id.toString(),
    metadata: { userId: session.userId.toString(), scope },
  }).catch(() => undefined);
  throw ApiError.unauthorized('This session was signed out for your security. Please sign in again.', 'REFRESH_REUSED');
};

/**
 * Read-only: the session this refresh token belongs to, if it is the session's current token (or
 * the one rotated within the grace window). Changes nothing and never counts as reuse; anything
 * else returns null and is left to rotate(), which keeps the theft detection.
 */
export const peek = async (refreshToken: string | undefined, scope: SessionScope): Promise<ISession | null> => {
  if (!refreshToken || typeof refreshToken !== 'string') return null;
  const [sid] = refreshToken.split('.');
  if (!sid || !Types.ObjectId.isValid(sid)) return null;
  const presented = hashToken(refreshToken);
  const now = new Date();
  const session = await Session.findOne({ _id: sid, scope, revokedAt: null, expiresAt: { $gt: now } }).lean();
  if (!session) return null;
  if (session.tokenHash === presented) return session;
  const recent = session.rotatedAt && now.getTime() - session.rotatedAt.getTime() <= env.SESSION_ROTATION_GRACE_MS;
  return session.prevTokenHash === presented && recent ? session : null;
};

// `scope` (optional on the functions below): customer app callers always pass 'customer', so customer
// sessions and staff sessions are never mixed up even though their owners live in different collections.
const scoped = (scope?: SessionScope) => (scope ? { scope } : {});

export const isActive = async (sessionId: string | undefined, userId: Types.ObjectId, scope?: SessionScope): Promise<boolean> => {
  if (!sessionId || !Types.ObjectId.isValid(sessionId)) return false;
  return Boolean(await Session.exists({ _id: sessionId, userId, ...scoped(scope), revokedAt: null, expiresAt: { $gt: new Date() } }));
};

export const revoke = async (sessionId: Types.ObjectId | string, userId: Types.ObjectId | string, reason = 'LOGOUT', scope?: SessionScope): Promise<boolean> => {
  const result = await Session.updateOne({ _id: sessionId, userId, ...scoped(scope), revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
  return result.modifiedCount === 1;
};

/** Revokes every active session of the user (optionally keeping one, e.g. the current device). */
export const revokeAll = async (userId: Types.ObjectId | string, reason: string, exceptSessionId?: string, scope?: SessionScope): Promise<number> => {
  const filter: Record<string, unknown> = { userId, ...scoped(scope), revokedAt: null };
  if (exceptSessionId && Types.ObjectId.isValid(exceptSessionId)) filter._id = { $ne: new Types.ObjectId(exceptSessionId) };
  const result = await Session.updateMany(filter, { $set: { revokedAt: new Date(), revokedReason: reason } });
  return result.modifiedCount;
};

/** Active sessions for "your devices"; never includes token hashes. */
export const listActive = async (userId: Types.ObjectId | string, currentSessionId?: string, scope?: SessionScope) => {
  const rows = await Session.find({ userId, ...scoped(scope), revokedAt: null, expiresAt: { $gt: new Date() } })
    .select('scope createdAt lastUsedAt expiresAt userAgent ip')
    .sort({ lastUsedAt: -1 })
    .lean();
  return rows.map((s) => ({
    id: s._id.toString(),
    scope: s.scope,
    createdAt: s.createdAt,
    lastUsedAt: s.lastUsedAt,
    expiresAt: s.expiresAt,
    userAgent: s.userAgent,
    current: s._id.toString() === currentSessionId,
  }));
};
