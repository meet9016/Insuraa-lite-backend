/**
 * Customer portal links.
 *
 * Staff and agents (customers.update, only for customers they may see — customerAccess.ts):
 *   create (or regenerate) a link: a new random link and a 6-digit PIN (or one the user chose),
 *   shown ONCE; creating a new one revokes the customer's previous link. List, revoke.
 * The customer (public, no login):
 *   POST /v1/portal/session { token, pin } -> a 30-minute portal session (verifyPortalToken);
 *   GET  /v1/portal/me -> their own policies only (customerId of the link), in that company only;
 *   GET  /v1/portal/policies/:id/documents/:docId -> a PDF of one of those policies.
 * The link token carries the company id (to find its database) and 32 random bytes; only its hash
 * is stored. Five wrong PINs lock the link for 15 minutes. A revoked link, a customer's link of
 * another company, or a company that is not accessible all answer "not found / unavailable".
 */
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId, runWithContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { generatePortalToken, verifyPortalToken } from '../../../core/auth/jwt.js';
import { resolveModels } from '../../../core/middlewares/tenantContext.middleware.js';
import { Tenant, ITenant } from '../../platform/tenants/tenant.model.js';
import { ACCESS_STATES } from '../../platform/tenants/tenantLifecycle.js';
import { currentState } from '../../platform/tenants/tenantLifecycle.service.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { getDocumentStore } from '../policies/policyDocuments.js';
import { prepareStored } from '../../platform/storage/documentStorage.js';
import { effectiveStatus } from '../policies/policy.service.js';
import { assertCustomerAccess, accessibleCustomerIds } from '../customers/customerAccess.js';
import { showMobile } from '../../../core/validation/contact.js';

const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60_000;
const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const linkUrl = (token: string) => `${env.CLIENT_URL.replace(/\/+$/, '')}/portal/${token}`;

const audit = (actor: Types.ObjectId | null, action: string, id: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({ actor: actor ? { kind: 'user', id: actor.toString() } : { kind: 'system' }, action: `tenant.portal.${action}`, resourceType: 'PortalLink', resourceId: id.toString(), metadata: { tenantId: getTenantId()?.toString(), ...metadata } });

const shape = (l: { _id: Types.ObjectId; customerId: Types.ObjectId; tokenHint: string; status: string; createdAt: Date; revokedAt?: Date | null; lastAccessAt?: Date | null; accessCount: number; lockedUntil?: Date | null }) => ({
  _id: l._id.toString(),
  customerId: l.customerId.toString(),
  linkHint: `…${l.tokenHint}`,
  status: l.status,
  locked: !!l.lockedUntil && l.lockedUntil.getTime() > Date.now(),
  createdAt: l.createdAt,
  revokedAt: l.revokedAt ?? null,
  lastAccessAt: l.lastAccessAt ?? null,
  accessCount: l.accessCount,
});

/** Creates a new link (revoking the customer's active one). Returns the link and PIN once. */
export const create = async (customerId: string, input: { pin?: string }, actorId: Types.ObjectId) => {
  if (!Types.ObjectId.isValid(customerId)) throw ApiError.notFound('Customer not found');
  await assertCustomerAccess(customerId);
  const { Customer, PortalLink } = tenantModels();
  const customer = await Customer.findById(customerId).select('name').lean();
  if (!customer) throw ApiError.notFound('Customer not found');
  const tenantId = getTenantId()!.toString();
  const token = `${tenantId}${crypto.randomBytes(32).toString('base64url')}`;
  const pin = input.pin ?? String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await PortalLink.updateMany({ customerId: customer._id, status: 'active' }, { $set: { status: 'revoked', revokedAt: new Date(), revokedBy: actorId } });
  const link = await PortalLink.create({ customerId: customer._id, tokenHash: hash(token), tokenHint: token.slice(-6), pinHash: await bcrypt.hash(pin, 10), createdBy: actorId });
  await audit(actorId, 'created', link._id, { customerId });
  return { link: shape(link), url: linkUrl(token), pin };
};

export const revoke = async (linkId: string, actorId: Types.ObjectId) => {
  if (!Types.ObjectId.isValid(linkId)) throw ApiError.notFound('Link not found');
  const { PortalLink } = tenantModels();
  const link = await PortalLink.findById(linkId);
  if (!link) throw ApiError.notFound('Link not found');
  await assertCustomerAccess(link.customerId).catch(() => {
    throw ApiError.notFound('Link not found');
  });
  if (link.status !== 'revoked') {
    link.set({ status: 'revoked', revokedAt: new Date(), revokedBy: actorId });
    await link.save();
    await audit(actorId, 'revoked', link._id, { customerId: link.customerId.toString() });
  }
  return shape(link);
};

/** Links of one customer, or of every customer the member may see (newest first). */
export const list = async (customerId?: string) => {
  const { PortalLink, Customer } = tenantModels();
  const filter: Record<string, unknown> = {};
  if (customerId) {
    if (!Types.ObjectId.isValid(customerId)) throw ApiError.notFound('Customer not found');
    await assertCustomerAccess(customerId);
    filter.customerId = new Types.ObjectId(customerId);
  } else {
    const ids = await accessibleCustomerIds();
    if (ids) filter.customerId = { $in: ids };
  }
  const rows = await PortalLink.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const customers = await Customer.find({ _id: { $in: rows.map((r) => r.customerId) } }).select('name phone').lean();
  const byId = new Map(customers.map((c) => [c._id.toString(), c]));
  const withUsers = await attachUsers(rows.map((r) => ({ ...shape(r), createdBy: r.createdBy })), ['createdBy']);
  return withUsers.map((r) => ({ ...r, customer: byId.get(r.customerId) ? { _id: r.customerId, name: byId.get(r.customerId)!.name, phone: byId.get(r.customerId)!.phone } : null }));
};

// ---------- public (the customer) ----------

const unavailable = () => new ApiError(404, 'This link is not valid any more. Ask your advisor for a new one.', undefined, 'PORTAL_LINK_INVALID');

/** Runs fn in the link's company (tenant id from the token), or throws "unavailable". */
const inCompany = async <T>(tenantId: string, fn: () => Promise<T>): Promise<T> => {
  if (!Types.ObjectId.isValid(tenantId)) throw unavailable();
  const tenant = (await Tenant.findById(tenantId).lean()) as ITenant | null;
  if (!tenant || !ACCESS_STATES.includes(currentState(tenant))) throw unavailable();
  const models = await resolveModels(tenant).catch(() => {
    throw unavailable();
  });
  return runWithContext({ tenantId: tenant._id, models, permissions: [] }, fn);
};

export const openSession = async (token: string, pin: string) => {
  if (typeof token !== 'string' || token.length < 40) throw unavailable();
  const tenantId = token.slice(0, 24);
  return inCompany(tenantId, async () => {
    const { PortalLink, Customer } = tenantModels();
    const link = await PortalLink.findOne({ tokenHash: hash(token), status: 'active' }).select('+pinHash');
    if (!link) throw unavailable();
    if (link.lockedUntil && link.lockedUntil.getTime() > Date.now()) throw new ApiError(429, 'Too many wrong PINs. Try again in 15 minutes.', undefined, 'PORTAL_LOCKED');
    if (!(await bcrypt.compare(pin, link.pinHash))) {
      link.failedAttempts += 1;
      if (link.failedAttempts >= LOCK_AFTER) {
        link.lockedUntil = new Date(Date.now() + LOCK_MS);
        link.failedAttempts = 0;
        await audit(null, 'locked', link._id);
      }
      await link.save();
      throw ApiError.unauthorized('Wrong PIN.', 'PORTAL_WRONG_PIN');
    }
    link.set({ failedAttempts: 0, lockedUntil: null, lastAccessAt: new Date(), accessCount: link.accessCount + 1 });
    await link.save();
    const customer = await Customer.findById(link.customerId).select('name').lean();
    return { sessionToken: generatePortalToken(tenantId, link._id.toString()), customerName: customer?.name ?? '' };
  });
};

/** The link of a portal session, if still active (each request re-checks it). */
const sessionLink = async (sessionToken: string) => {
  let payload;
  try {
    payload = verifyPortalToken(sessionToken);
  } catch {
    throw ApiError.unauthorized('Your session ended. Open your link again.', 'PORTAL_SESSION_ENDED');
  }
  return payload;
};

export const view = async (sessionToken: string) => {
  const p = await sessionLink(sessionToken);
  return inCompany(p.tid, async () => {
    const { PortalLink, Customer, Policy } = tenantModels();
    const link = await PortalLink.findOne({ _id: p.lid, status: 'active' }).lean();
    if (!link) throw unavailable();
    const [customer, policies, tenant] = await Promise.all([
      Customer.findById(link.customerId).select('name phone email').lean(),
      Policy.find({ customerId: link.customerId, status: { $ne: 'Draft' } })
        .select('policyNumber type insurer planName sumInsuredPaise premiumPaise premiumFrequency startDate endDate status insuredPersons nominee documents')
        .sort({ endDate: -1 })
        .lean(),
      Tenant.findById(p.tid).select('name').lean(),
    ]);
    if (!customer) throw unavailable();
    return {
      company: tenant?.name ?? '',
      customer: { name: customer.name, phone: showMobile(customer.phone?.replace(/\D/g, '').slice(-10)), email: customer.email ?? null },
      policies: policies.map((x) => ({
        _id: x._id.toString(),
        policyNumber: x.policyNumber,
        type: x.type,
        insurer: x.insurer,
        planName: x.planName ?? null,
        sumInsuredPaise: x.sumInsuredPaise,
        premiumPaise: x.premiumPaise,
        premiumFrequency: x.premiumFrequency,
        startDate: x.startDate,
        endDate: x.endDate,
        status: effectiveStatus(x),
        insuredPersons: (x.insuredPersons ?? []).map((ip) => ({ name: ip.name, relationship: ip.relationship ?? null })),
        nominee: x.nominee?.name ?? null,
        documents: (x.documents ?? []).map((d) => ({ documentId: d.documentId, fileName: d.fileName })),
      })),
    };
  });
};

export const document = async (sessionToken: string, policyId: string, documentId: string) => {
  const p = await sessionLink(sessionToken);
  if (!Types.ObjectId.isValid(policyId)) throw ApiError.notFound('Document not found');
  return inCompany(p.tid, async () => {
    const { PortalLink, Policy } = tenantModels();
    const link = await PortalLink.findOne({ _id: p.lid, status: 'active' }).lean();
    if (!link) throw unavailable();
    const policy = await Policy.findOne({ _id: new Types.ObjectId(policyId), customerId: link.customerId }).select('documents').lean();
    const doc = policy?.documents?.find((d) => d.documentId === documentId);
    if (!doc) throw ApiError.notFound('Document not found');
    // Prepared inside the agency's context; read later by the controller (prepareStored keeps the context).
    const content = await prepareStored(doc, doc.documentId, (range) => getDocumentStore().open(p.tid, doc.documentId, range));
    return { doc, content };
  });
};
