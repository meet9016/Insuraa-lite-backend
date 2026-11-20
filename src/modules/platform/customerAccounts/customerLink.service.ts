/**
 * Customer links: which agencies a customer account belongs to, whether each agency is usable right
 * now, and revoking links.
 *
 * Availability is computed per link from the agency's lifecycle (tenantLifecycle.ts) and workspace
 * state, never stored: one expired or suspended agency affects only its own link.
 *   available  ACCESS_STATES and a usable workspace (READY or LEGACY_SHARED)
 *   preparing  still being provisioned / provisioning failed / workspace not ready
 *   expired    trial over (TRIAL_EXPIRED, CLEANUP_ELIGIBLE)
 *   suspended  SUSPENDED
 *   closed     being deleted or deleted
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { withTransaction } from '../../../core/db/transaction.js';
import { Tenant, ITenant } from '../tenants/tenant.model.js';
import { ACCESS_STATES, CLOSED_STATES, NOT_READY_STATES, TRIAL_OVER_STATES } from '../tenants/tenantLifecycle.js';
import { currentState } from '../tenants/tenantLifecycle.service.js';
import * as AuditService from '../audit/audit.service.js';
import { CustomerLink, ICustomerLink, LinkActor, LinkRevokeReason } from './customerLink.model.js';

export type AgencyAvailability = 'available' | 'preparing' | 'expired' | 'suspended' | 'closed';

export const availabilityOf = (tenant: ITenant | null | undefined): AgencyAvailability => {
  if (!tenant) return 'closed';
  const state = currentState(tenant);
  if (CLOSED_STATES.includes(state)) return 'closed';
  if (TRIAL_OVER_STATES.includes(state)) return 'expired';
  if (state === 'SUSPENDED') return 'suspended';
  if (NOT_READY_STATES.includes(state)) return 'preparing';
  if (ACCESS_STATES.includes(state)) {
    const infra = tenant.infra?.status;
    // A pre-registry tenant (no infra yet) is backfilled by the first staff request; until then: preparing.
    return infra === 'READY' || infra === 'LEGACY_SHARED' ? 'available' : 'preparing';
  }
  return 'closed';
};

/** The error a customer gets for an agency that is not available (403, or 503 while preparing). */
export const agencyUnavailable = (availability: Exclude<AgencyAvailability, 'available'>) => {
  const reason = availability.toUpperCase();
  const messages: Record<string, string> = {
    EXPIRED: 'This agency is not available in the app right now. Please contact your agency.',
    SUSPENDED: 'This agency is not available in the app right now. Please contact your agency.',
    CLOSED: 'This agency is no longer available in the app.',
    PREPARING: 'This agency is being set up. Please try again later.',
  };
  return new ApiError(availability === 'preparing' ? 503 : 403, messages[reason], { reason }, 'AGENCY_UNAVAILABLE');
};

export interface LinkSummary {
  id: string;
  tenantId: string;
  agencyName: string;
  availability: AgencyAvailability;
  linkedAt: Date;
}

/** The account's active links with their agency's current availability (closed agencies hidden). */
export const listForAccount = async (accountId: Types.ObjectId | string): Promise<LinkSummary[]> => {
  const links = await CustomerLink.find({ accountId, status: 'active' }).sort({ linkedAt: 1 }).lean();
  if (!links.length) return [];
  const tenants = (await Tenant.find({ _id: { $in: links.map((l) => l.tenantId) } }).lean()) as ITenant[];
  const byId = new Map(tenants.map((t) => [t._id.toString(), t]));
  return links
    .map((l) => {
      const tenant = byId.get(l.tenantId.toString());
      return { id: l._id.toString(), tenantId: l.tenantId.toString(), agencyName: tenant?.name ?? '', availability: availabilityOf(tenant), linkedAt: l.linkedAt };
    })
    .filter((l) => l.availability !== 'closed')
    .sort((a, b) => a.agencyName.localeCompare(b.agencyName));
};

/** An active link of this account (or 404 LINK_NOT_FOUND). */
export const getOwned = async (accountId: Types.ObjectId | string, linkId: string): Promise<ICustomerLink> => {
  if (!Types.ObjectId.isValid(linkId)) throw new ApiError(404, 'Agency not found.', undefined, 'LINK_NOT_FOUND');
  const link = await CustomerLink.findOne({ _id: linkId, accountId, status: 'active' }).lean();
  if (!link) throw new ApiError(404, 'Agency not found.', undefined, 'LINK_NOT_FOUND');
  return link;
};

export const activeFor = (tenantId: Types.ObjectId | string, customerId: Types.ObjectId | string) => CustomerLink.findOne({ tenantId, customerId, status: 'active' }).lean();

const auditActor = (actor: LinkActor) =>
  actor.kind === 'staff' ? { kind: 'user' as const, id: actor.id?.toString() ?? null } : actor.kind === 'customer' ? { kind: 'customer' as const, id: actor.id?.toString() ?? null } : { kind: 'system' as const, id: 'customer-links' };

/** Revokes the active link of one agency customer record (no-op when there is none). */
export const revokeForCustomer = async (tenantId: Types.ObjectId | string, customerId: Types.ObjectId | string, reason: LinkRevokeReason, actor: LinkActor): Promise<boolean> => {
  const link = await CustomerLink.findOneAndUpdate(
    { tenantId, customerId, status: 'active' },
    { $set: { status: 'revoked', revokedAt: new Date(), revokedBy: actor, revokedReason: reason } },
    { returnDocument: 'after' }
  ).lean();
  if (!link) return false;
  await AuditService.record({ actor: auditActor(actor), action: 'customer.link.revoked', resourceType: 'CustomerLink', resourceId: link._id.toString(), metadata: { tenantId: link.tenantId.toString(), reason } }).catch(() => undefined);
  return true;
};

/**
 * Customer merge (customer.service.ts merge): the merged-away record's link moves to the kept record,
 * for the same account (the same person). The old link is revoked (CUSTOMER_MERGED) and a new one is
 * created in one platform transaction. Callers refuse the merge when both records have a link.
 */
export const moveOnMerge = async (link: ICustomerLink, intoCustomerId: Types.ObjectId, actorId: Types.ObjectId) => {
  const moved = await withTransaction(async (session) => {
    const revoked = await CustomerLink.updateOne(
      { _id: link._id, status: 'active' },
      { $set: { status: 'revoked', revokedAt: new Date(), revokedBy: { kind: 'staff', id: actorId }, revokedReason: 'CUSTOMER_MERGED' } },
      { session }
    );
    if (revoked.modifiedCount !== 1) return null;
    const [created] = await CustomerLink.create([{ accountId: link.accountId, tenantId: link.tenantId, customerId: intoCustomerId, invitationId: link.invitationId ?? null, linkedAt: new Date() }], { session });
    return created;
  });
  if (moved) await AuditService.record({ actor: { kind: 'user', id: actorId.toString() }, action: 'customer.link.moved_on_merge', resourceType: 'CustomerLink', resourceId: moved._id.toString(), metadata: { tenantId: link.tenantId.toString(), fromLinkId: link._id.toString() } }).catch(() => undefined);
  return moved;
};

/** Tenant deletion: revokes every link of the agency. */
export const revokeAllForTenant = async (tenantId: Types.ObjectId | string, reason: LinkRevokeReason = 'TENANT_DELETED'): Promise<number> => {
  const res = await CustomerLink.updateMany({ tenantId, status: 'active' }, { $set: { status: 'revoked', revokedAt: new Date(), revokedBy: { kind: 'system', id: null }, revokedReason: reason } });
  return res.modifiedCount;
};

/** Throttled "last used" (at most every 5 minutes), never awaited by the request. */
const touched = new Map<string, number>();
export const touch = (linkId: Types.ObjectId) => {
  const key = linkId.toString();
  const now = Date.now();
  if ((touched.get(key) ?? 0) > now - 5 * 60_000) return;
  touched.set(key, now);
  if (touched.size > 10_000) touched.clear();
  void CustomerLink.updateOne({ _id: linkId }, { $set: { lastUsedAt: new Date() } }).catch(() => undefined);
};
