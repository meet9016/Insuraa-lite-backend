/**
 * When each client company last used Insuraa, for the Super Admin and sales staff (Clients list,
 * client page, CRM dashboards).
 *
 * Two timestamps, UTC, on the tenant (any user of the company) and on each membership (that user in
 * that company):
 * - lastLoginAt: a successful sign-in INTO the company (AuthService: login that lands in it, the
 *   workspace picker, switching to it, registration, accepting an invitation). Token refreshes are
 *   not logins.
 * - lastActiveAt: the latest meaningful request of a signed-in user (tenantContext middleware calls
 *   touch(); background polling is skipped there). Also moved by every login.
 *
 * Writes are throttled so ordinary use costs at most one write per user per ACTIVITY_WRITE_INTERVAL:
 * an in-process cache skips repeat calls, and the update itself only matches when the stored value
 * is older than the interval, so several API servers stay bounded too. Failures never affect the
 * user's request (logged, then ignored). Super Admin and staff requests never reach this code.
 */
import { Types } from 'mongoose';
import { Tenant } from './tenant.model.js';
import { Membership } from '../memberships/membership.model.js';

/** At most one lastActiveAt write per membership (and per tenant) in this window. */
export const ACTIVITY_WRITE_INTERVAL_MS = 5 * 60 * 1000;
/** The in-process cache is emptied when it grows past this (it only saves writes, never decides them). */
const MAX_CACHED = 20_000;

const lastWrite = new Map<string, number>();

const olderThan = (field: string, cutoff: Date) => ({ $or: [{ [field]: null }, { [field]: { $lt: cutoff } }] });

const remember = (key: string, at: number) => {
  if (lastWrite.size >= MAX_CACHED) lastWrite.clear();
  lastWrite.set(key, at);
};

/** A successful sign-in into the company: moves lastLoginAt and lastActiveAt (never backwards). */
export const recordLogin = async (tenantId: Types.ObjectId | string, userId: Types.ObjectId | string, now = new Date()): Promise<void> => {
  try {
    const tid = new Types.ObjectId(String(tenantId));
    const [, membership] = await Promise.all([
      Tenant.updateOne({ _id: tid }, { $max: { 'activity.lastLoginAt': now, 'activity.lastActiveAt': now } }),
      Membership.findOneAndUpdate({ userId, tenantId: tid }, { $max: { lastLoginAt: now, lastActiveAt: now } }, { projection: { _id: 1 } }).lean(),
    ]);
    if (membership) remember(membership._id.toString(), now.getTime());
  } catch (error) {
    console.error(`⚠️ Could not record a sign-in for client ${String(tenantId)}: ${(error as Error).message}`);
  }
};

/**
 * A meaningful request by a member of the company. Returns whether anything was written (tests);
 * callers do not wait for it.
 */
export const touch = async (tenantId: Types.ObjectId, membershipId: Types.ObjectId, now = new Date()): Promise<boolean> => {
  const key = membershipId.toString();
  const previous = lastWrite.get(key);
  if (previous !== undefined && now.getTime() - previous < ACTIVITY_WRITE_INTERVAL_MS) return false;
  remember(key, now.getTime());
  const cutoff = new Date(now.getTime() - ACTIVITY_WRITE_INTERVAL_MS);
  try {
    const [m, t] = await Promise.all([
      Membership.updateOne({ _id: membershipId, ...olderThan('lastActiveAt', cutoff) }, { $set: { lastActiveAt: now } }),
      Tenant.updateOne({ _id: tenantId, ...olderThan('activity.lastActiveAt', cutoff) }, { $set: { 'activity.lastActiveAt': now } }),
    ]);
    return m.modifiedCount + t.modifiedCount > 0;
  } catch (error) {
    lastWrite.delete(key);
    console.error(`⚠️ Could not record activity for client ${tenantId.toString()}: ${(error as Error).message}`);
    return false;
  }
};

/** Tests: forget the in-process throttle. */
export const clearThrottle = (): void => lastWrite.clear();
