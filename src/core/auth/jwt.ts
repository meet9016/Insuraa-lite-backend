/**
 * Signing and verifying access JWTs (HS256 only).
 *
 * Token kinds: `platform` (super admin, /platform routes), `tenant` (bound to one tenant via
 * `tid`, /app routes) and a 10-minute `select` token used only to pick a workspace after login.
 * Each verify* function rejects the other kinds, so one can't be used in place of another.
 * Every token carries `sid` (the device session, sessions/session.model.ts) and `sv`
 * (user.sessionVersion), so revoking a session or logging out everywhere stops it.
 * Access tokens live JWT_EXPIRES_IN (15 minutes by default). Refresh tokens are not JWTs: they are
 * opaque, rotated session tokens (session.service.ts) sent only in an httpOnly cookie.
 */
import jwt, { SignOptions } from 'jsonwebtoken';
import { env } from '../../config/env.js';

export type TokenScope = 'platform' | 'tenant';

export interface AccessPayload {
  sub: string; // user id
  scope: TokenScope;
  tid?: string; // tenant id (tenant scope only)
  role?: string; // membership role at issue time (informational; checks use the database)
  sv: number; // user.sessionVersion
  sid: string; // session id
}

interface SelectionPayload {
  sub: string;
  scope: 'select';
  sv: number;
  sid: string;
}

const ALGORITHM = 'HS256' as const;

const sign = (payload: object, expiresIn: string) =>
  jwt.sign(payload, env.JWT_SECRET, { algorithm: ALGORITHM, expiresIn: expiresIn as SignOptions['expiresIn'] });

const verify = (token: string) => jwt.verify(token, env.JWT_SECRET, { algorithms: [ALGORITHM] });

export const generateAccessToken = (payload: AccessPayload): string => sign(payload, env.JWT_EXPIRES_IN);

export const generateSelectionToken = (userId: string, sv: number, sid: string): string =>
  sign({ sub: userId, scope: 'select', sv, sid } satisfies SelectionPayload, '10m');

export const verifyAccessToken = (token: string): AccessPayload => {
  const decoded = verify(token) as AccessPayload | SelectionPayload;
  if (decoded.scope !== 'platform' && decoded.scope !== 'tenant') {
    throw new jwt.JsonWebTokenError('Not an access token');
  }
  return decoded;
};

export const verifySelectionToken = (token: string): SelectionPayload => {
  const decoded = verify(token) as SelectionPayload;
  if (decoded.scope !== 'select') throw new jwt.JsonWebTokenError('Not a selection token');
  return decoded;
};

/**
 * Customer portal session (scope 'portal'): one customer's portal link in one company, after the
 * PIN was entered. Rejected by verifyAccessToken, so it can't reach the app or platform routes.
 */
export interface PortalPayload {
  scope: 'portal';
  tid: string;
  lid: string;
}
export const generatePortalToken = (tenantId: string, linkId: string): string => sign({ scope: 'portal', tid: tenantId, lid: linkId } satisfies PortalPayload, '30m');
export const verifyPortalToken = (token: string): PortalPayload => {
  const decoded = verify(token) as PortalPayload;
  if (decoded.scope !== 'portal' || !decoded.tid || !decoded.lid) throw new jwt.JsonWebTokenError('Not a portal token');
  return decoded;
};

/**
 * Customer app access token (scope 'customer', Insuraa Customer mobile app). `sub` is the
 * CustomerAccount id (platform `customeraccounts`), never a staff User id.
 * - account-level: no lid/tid/cid; reaches only /v1/customer/auth/* and /v1/customer/me*.
 * - link-bound: lid (CustomerLink), tid (agency) and cid (the agency's Customer record); required by
 *   customerContext for agency data, which re-checks the link on every request.
 * Rejected by verifyAccessToken (staff and platform routes), verifySelectionToken and verifyPortalToken.
 */
export interface CustomerAccessPayload {
  scope: 'customer';
  sub: string;
  sid: string;
  sv: number;
  lid?: string;
  tid?: string;
  cid?: string;
}
export const generateCustomerAccessToken = (payload: Omit<CustomerAccessPayload, 'scope'>): string =>
  sign({ ...payload, scope: 'customer' } satisfies CustomerAccessPayload, env.JWT_EXPIRES_IN);
export const verifyCustomerToken = (token: string): CustomerAccessPayload => {
  const decoded = verify(token) as CustomerAccessPayload;
  if (decoded.scope !== 'customer' || !decoded.sub || !decoded.sid || typeof decoded.sv !== 'number') throw new jwt.JsonWebTokenError('Not a customer token');
  const bound = [decoded.lid, decoded.tid, decoded.cid].filter(Boolean).length;
  if (bound !== 0 && bound !== 3) throw new jwt.JsonWebTokenError('Malformed customer token');
  return decoded;
};
