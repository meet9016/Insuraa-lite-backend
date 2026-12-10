/**
 * Customer document vault (Phase 4): the owner's operations, sharing, agent document requests, and
 * staff access to documents shared with them. PERMISSIONS.md §5–6.
 *
 * Rules:
 * - Customer functions run in customerContext: every query has the token's agency (tenantScopePlugin)
 *   AND ownerCustomerId = the linked customer. Another customer's id answers 404.
 * - Nobody but the owner reaches a document without an active, unexpired grant pinned to that version;
 *   staff also need documents.sharedRead and must still be able to see the customer (assertCustomerAccess).
 *   Owners/admins get NO automatic access. A document request grants nothing; only approval does.
 * - Content is streamed only when the version passed the malware scan (or MALWARE_SCAN_MODE=off, or dev_skip outside production),
 *   and every view / download is written to DocumentActivity BEFORE streaming.
 * - Deleting soft-deletes, revokes every grant at once, and leaves the files for the purge after
 *   VAULT_DELETE_RETENTION_DAYS (vault.jobs.ts).
 */
import { Readable } from 'node:stream';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext, getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { assertCustomerAccess, accessibleCustomerIds } from '../customers/customerAccess.js';
import { loadAgents } from '../agents/agent.directory.js';
import { Membership } from '../../platform/memberships/membership.model.js';
import { User } from '../../platform/users/user.model.js';
import { currentCustomer } from '../../customer/currentCustomer.js';
import * as Notifications from '../customerRequests/notifications.service.js';
import { DocumentVersion, IDocumentActivity, IDocumentGrant, IDocumentRequest, IVaultDocument, VAULT_CATEGORIES, VaultActor, VaultCategory } from './vault.models.js';
import { LocalVaultStore, getScanner, getVaultStore, inspectUpload, cleanName } from './vault.storage.js';

const DAY = 86_400_000;
const ids = (xs: (Types.ObjectId | null | undefined)[]) => xs.filter((x): x is Types.ObjectId => !!x);
const notFound = (what = 'Document') => ApiError.notFound(`${what} not found`);
const dateOnly = (d?: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const isLive = (g: Pick<IDocumentGrant, 'status' | 'expiresAt'>) => g.status === 'active' && (!g.expiresAt || g.expiresAt.getTime() > Date.now());
const usable = (v: DocumentVersion) => !v.removedAt && (v.scanStatus === 'clean' || v.scanStatus === 'not_scanned' || (v.scanStatus === 'skipped_dev' && env.APP_ENV !== 'production'));

// ---------- actors ----------

const customerActor = async (): Promise<VaultActor> => {
  const { customerId } = currentCustomer();
  const c = await tenantModels().Customer.findById(customerId).select('name').lean();
  return { kind: 'customer', id: customerId, name: c?.name ?? 'Customer', role: 'customer' };
};

export const staffActor = async (userId: Types.ObjectId, role: string): Promise<VaultActor> => {
  const u = await User.findById(userId).select('name').lean();
  return { kind: 'staff', id: userId, name: u?.name ?? 'Staff', role };
};

const record = (a: { ownerCustomerId: Types.ObjectId; documentId?: Types.ObjectId | null; action: IDocumentActivity['action']; actor: VaultActor; versionNo?: number | null; grantId?: Types.ObjectId | null; requestId?: Types.ObjectId | null }) =>
  tenantModels().DocumentActivity.create({ ...a, at: new Date() });

// ---------- shaping ----------

const versionShape = (v: DocumentVersion) => ({ version: v.version, mimeType: v.mimeType, sizeBytes: v.sizeBytes, pages: v.pages ?? null, scanStatus: v.scanStatus, uploadedAt: v.uploadedAt, uploadedBy: v.uploadedBy.name, available: usable(v) });

const brief = (d: IVaultDocument, sharedCount = 0) => {
  const current = d.versions.find((v) => v.version === d.currentVersion)!;
  return { id: d._id.toString(), name: d.name, category: d.category, expiryDate: dateOnly(d.expiryDate), mimeType: current.mimeType, sizeBytes: current.sizeBytes, version: d.currentVersion, scanStatus: current.scanStatus, available: usable(current), sharedCount, updatedAt: d.updatedAt };
};

const grantShape = (g: IDocumentGrant) => ({
  id: g._id.toString(),
  documentId: g.documentId.toString(),
  version: g.versionNo,
  grantee: { kind: g.grantee.kind, name: g.grantee.name, role: g.grantee.role },
  permissions: g.permissions,
  purpose: g.purpose,
  expiresAt: g.expiresAt ?? null,
  active: isLive(g),
  status: g.status === 'revoked' ? 'revoked' : isLive(g) ? 'active' : 'expired',
  grantedAt: g.grantedAt,
  revokedAt: g.revokedAt ?? null,
});

// ---------- owner (customer) ----------

const myDoc = async (id: string) => {
  const doc = await tenantModels().VaultDocument.findOne({ _id: new Types.ObjectId(id), ownerCustomerId: currentCustomer().customerId, status: 'active' });
  if (!doc) throw notFound();
  return doc;
};

const assertMyPolicy = async (policyId?: string | null) => {
  if (!policyId) return null;
  const p = await tenantModels().Policy.exists({ _id: new Types.ObjectId(policyId), customerId: currentCustomer().customerId, status: { $ne: 'Draft' } });
  if (!p) throw ApiError.badRequest('Choose one of your policies.', 'POLICY_NOT_FOUND');
  return new Types.ObjectId(policyId);
};

export const summary = async () => {
  const { customerId } = currentCustomer();
  const { VaultDocument, DocumentRequest } = tenantModels();
  const [byCategory, used, pendingRequests] = await Promise.all([
    VaultDocument.aggregate<{ _id: string; n: number }>([{ $match: { ownerCustomerId: customerId, status: 'active' } }, { $group: { _id: '$category', n: { $sum: 1 } } }]),
    usedBytes(customerId),
    DocumentRequest.countDocuments({ customerId, status: 'Pending', expiresAt: { $gt: new Date() } }),
  ]);
  const counts = Object.fromEntries(VAULT_CATEGORIES.map((c) => [c, byCategory.find((b) => b._id === c)?.n ?? 0]));
  return { counts, total: byCategory.reduce((s, b) => s + b.n, 0), usedBytes: used, quotaBytes: env.CUSTOMER_VAULT_QUOTA_MB * 1024 * 1024, maxFileBytes: env.CUSTOMER_UPLOAD_MAX_MB * 1024 * 1024, pendingRequests };
};

const usedBytes = async (customerId: Types.ObjectId) =>
  (
    await tenantModels().VaultDocument.aggregate<{ total: number }>([
      { $match: { ownerCustomerId: customerId, status: 'active' } },
      { $unwind: '$versions' },
      { $match: { 'versions.removedAt': null } },
      { $group: { _id: null, total: { $sum: '$versions.sizeBytes' } } },
    ])
  )[0]?.total ?? 0;

export const list = async (q: { category?: VaultCategory; q?: string; page: number; limit: number }) => {
  const { customerId } = currentCustomer();
  const { VaultDocument, DocumentGrant } = tenantModels();
  const filter: Record<string, unknown> = { ownerCustomerId: customerId, status: 'active', ...(q.category ? { category: q.category } : {}) };
  if (q.q) filter.nameKey = { $regex: q.q.normalize('NFC').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') };
  const [rows, total] = await Promise.all([VaultDocument.find(filter).sort({ updatedAt: -1, _id: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), VaultDocument.countDocuments(filter)]);
  const grants = await DocumentGrant.find({ documentId: { $in: rows.map((r) => r._id) }, status: 'active' }).select('documentId status expiresAt').lean();
  const shared = new Map<string, number>();
  for (const g of grants) if (isLive(g)) shared.set(g.documentId.toString(), (shared.get(g.documentId.toString()) ?? 0) + 1);
  return { items: rows.map((d) => brief(d as IVaultDocument, shared.get(d._id.toString()) ?? 0)), total, page: q.page, limit: q.limit };
};

export const detail = async (id: string) => {
  const doc = await myDoc(id);
  const grants = await tenantModels().DocumentGrant.find({ documentId: doc._id }).sort({ grantedAt: -1 }).limit(50).lean();
  return {
    ...brief(doc.toObject() as IVaultDocument, grants.filter(isLive).length),
    notes: doc.notes ?? null,
    relatedPolicyId: doc.relatedPolicyId?.toString() ?? null,
    createdAt: doc.createdAt,
    versions: doc.versions.filter((v) => !v.removedAt).sort((a, b) => b.version - a.version).map(versionShape),
    grants: grants.map((g) => grantShape(g as IDocumentGrant)),
  };
};

/** Stores a checked upload; returns the new version (the caller saves the document). */
const storeVersion = async (filePath: string, originalName: string, documentId: Types.ObjectId, version: number, actor: VaultActor): Promise<DocumentVersion> => {
  const { customerId } = currentCustomer();
  const info = await inspectUpload(filePath, originalName);
  if ((await usedBytes(customerId)) + info.sizeBytes > env.CUSTOMER_VAULT_QUOTA_MB * 1024 * 1024) throw ApiError.conflict('Your document storage is full. Delete documents you no longer need.', 'QUOTA_EXCEEDED');
  const versionId = new Types.ObjectId();
  const storageKey = await getVaultStore().put({ tenantId: getTenantId()!.toString(), customerId: customerId.toString(), documentId: documentId.toString(), versionId: versionId.toString() }, filePath);
  const scan = await getScanner().scan(filePath);
  if (scan === 'infected') {
    await getVaultStore().remove(storageKey);
    await record({ ownerCustomerId: customerId, documentId, action: 'scan_failed', actor: { kind: 'system', name: 'Malware scan' }, versionNo: version });
    throw new ApiError(422, 'This file was blocked by the security scan.', undefined, 'FILE_BLOCKED');
  }
  return { _id: versionId, version, storageKey, originalName: cleanName(originalName) || 'document', mimeType: info.mimeType, sizeBytes: info.sizeBytes, sha256: info.sha256, pages: info.pages, scanStatus: scan === 'error' ? 'error' : scan, uploadedAt: new Date(), uploadedBy: actor };
};

export const upload = async (file: { path: string; originalname: string }, input: { name?: string; category: VaultCategory; expiryDate?: string | null; notes?: string | null; relatedPolicyId?: string | null }) => {
  const { customerId } = currentCustomer();
  const actor = await customerActor();
  const relatedPolicyId = await assertMyPolicy(input.relatedPolicyId);
  const documentId = new Types.ObjectId();
  const version = await storeVersion(file.path, file.originalname, documentId, 1, actor);
  try {
    await tenantModels().VaultDocument.create({
      _id: documentId,
      ownerCustomerId: customerId,
      category: input.category,
      name: cleanName(input.name || file.originalname.replace(/\.[^.]+$/, '')) || 'Document',
      notes: input.notes ?? null,
      expiryDate: input.expiryDate ? new Date(input.expiryDate) : null,
      relatedPolicyId,
      versions: [version],
      currentVersion: 1,
      createdBy: actor,
      updatedBy: actor,
    });
  } catch (e) {
    await getVaultStore().remove(version.storageKey).catch(() => undefined);
    throw e;
  }
  await record({ ownerCustomerId: customerId, documentId, action: 'uploaded', actor, versionNo: 1 });
  return detail(documentId.toString());
};

export const addVersion = async (id: string, file: { path: string; originalname: string }) => {
  const doc = await myDoc(id);
  if (doc.versions.filter((v) => !v.removedAt).length >= 20) throw ApiError.conflict('A document can keep at most 20 versions.', 'TOO_MANY_VERSIONS');
  const actor = await customerActor();
  const next = Math.max(...doc.versions.map((v) => v.version)) + 1;
  const version = await storeVersion(file.path, file.originalname, doc._id, next, actor);
  const saved = await tenantModels().VaultDocument.updateOne({ _id: doc._id, status: 'active', currentVersion: doc.currentVersion }, { $push: { versions: version }, $set: { currentVersion: next, updatedBy: actor } });
  if (saved.modifiedCount !== 1) {
    await getVaultStore().remove(version.storageKey).catch(() => undefined);
    throw ApiError.conflict('The document changed meanwhile. Try again.', 'DOCUMENT_CHANGED');
  }
  await record({ ownerCustomerId: doc.ownerCustomerId, documentId: doc._id, action: 'version_added', actor, versionNo: next });
  return detail(id);
};

export const update = async (id: string, input: { name?: string; category?: VaultCategory; expiryDate?: string | null; notes?: string | null; relatedPolicyId?: string | null }) => {
  const doc = await myDoc(id);
  const actor = await customerActor();
  const renamed = input.name !== undefined && cleanName(input.name) !== doc.name;
  if (input.name !== undefined) doc.name = cleanName(input.name) || doc.name;
  if (input.category !== undefined) doc.category = input.category;
  if (input.expiryDate !== undefined) doc.expiryDate = input.expiryDate ? new Date(input.expiryDate) : null;
  if (input.notes !== undefined) doc.notes = input.notes;
  if (input.relatedPolicyId !== undefined) doc.relatedPolicyId = await assertMyPolicy(input.relatedPolicyId);
  doc.updatedBy = actor;
  await doc.save();
  await record({ ownerCustomerId: doc.ownerCustomerId, documentId: doc._id, action: renamed ? 'renamed' : 'updated', actor });
  return detail(id);
};

export const remove = async (id: string) => {
  const doc = await myDoc(id);
  const actor = await customerActor();
  const now = new Date();
  await tenantModels().VaultDocument.updateOne({ _id: doc._id, status: 'active' }, { $set: { status: 'deleted', deletedAt: now, purgeAfter: new Date(now.getTime() + env.VAULT_DELETE_RETENTION_DAYS * DAY), updatedBy: actor } });
  const revoked = await tenantModels().DocumentGrant.updateMany({ documentId: doc._id, status: 'active' }, { $set: { status: 'revoked', revokedAt: now, revokedBy: actor } });
  await record({ ownerCustomerId: doc.ownerCustomerId, documentId: doc._id, action: 'deleted', actor });
  return { deleted: true, grantsRevoked: revoked.modifiedCount };
};

export const openOwn = async (id: string, versionNo: number | undefined, disposition: 'inline' | 'attachment') => {
  const doc = await myDoc(id);
  const v = doc.versions.find((x) => x.version === (versionNo ?? doc.currentVersion) && !x.removedAt);
  if (!v) throw notFound('Version');
  return stream(doc, v, disposition, await customerActor(), null);
};

const stream = async (doc: Pick<IVaultDocument, '_id' | 'ownerCustomerId' | 'name'>, v: DocumentVersion, disposition: 'inline' | 'attachment', actor: VaultActor, grantId: Types.ObjectId | null): Promise<{ stream: Readable; mimeType: string; sizeBytes: number; fileName: string }> => {
  if (v.scanStatus === 'pending') throw ApiError.conflict('This document is still being checked. Try again in a moment.', 'DOCUMENT_NOT_READY');
  if (!usable(v)) throw ApiError.conflict('This document could not be checked and is blocked.', 'DOCUMENT_BLOCKED');
  // Audited before any byte leaves the server; no record, no content.
  await record({ ownerCustomerId: doc.ownerCustomerId, documentId: doc._id, action: disposition === 'attachment' ? 'downloaded' : 'viewed', actor, versionNo: v.version, grantId });
  const s = await getVaultStore().open(v.storageKey);
  if (!s) throw notFound();
  const ext = v.mimeType === 'application/pdf' ? 'pdf' : v.mimeType === 'image/png' ? 'png' : 'jpg';
  return { stream: s, mimeType: v.mimeType, sizeBytes: v.sizeBytes, fileName: `${doc.name}.${ext}` };
};

export const activity = async (id?: string) => {
  const { customerId } = currentCustomer();
  if (id) await myDoc(id);
  const rows = await tenantModels().DocumentActivity.find({ ownerCustomerId: customerId, ...(id ? { documentId: new Types.ObjectId(id) } : {}) }).sort({ at: -1 }).limit(100).lean();
  const names = id ? new Map() : new Map((await tenantModels().VaultDocument.find({ _id: { $in: ids(rows.map((r) => r.documentId)) } }).select('name').lean()).map((d) => [d._id.toString(), d.name]));
  return rows.map((r) => ({ id: r._id.toString(), action: r.action, actor: { name: r.actor.name, role: r.actor.role ?? r.actor.kind }, version: r.versionNo ?? null, documentId: r.documentId?.toString() ?? null, documentName: r.documentId ? names.get(r.documentId.toString()) ?? null : null, at: r.at }));
};

// ---------- sharing ----------

/** People the customer may share with: agents on their policies, and the agency's owner / admins / managers. */
export const shareTargets = async () => {
  const { customerId } = currentCustomer();
  const tenantId = getTenantId()!;
  const agentIds = (await tenantModels().Policy.distinct('agentId', { customerId, agentId: { $ne: null } })) as Types.ObjectId[];
  const agents = (await loadAgents(agentIds)).filter((a) => a.status === 'active' && a.membership);
  const staff = await Membership.find({ tenantId, status: 'active', role: { $in: ['owner', 'admin', 'manager'] } }).select('userId role').lean();
  const users = new Map((await User.find({ _id: { $in: staff.map((m) => m.userId) } }).select('name').lean()).map((u) => [u._id.toString(), u.name]));
  const out = new Map<string, { userId: string; name: string; role: string }>();
  for (const a of agents) out.set(a.membership!.userId.toString(), { userId: a.membership!.userId.toString(), name: a.name, role: 'agent' });
  for (const m of staff) if (!out.has(m.userId.toString())) out.set(m.userId.toString(), { userId: m.userId.toString(), name: users.get(m.userId.toString()) ?? 'Staff', role: m.role });
  return [...out.values()];
};

export const share = async (id: string, input: { userId: string; download: boolean; expiresInDays: number }) => {
  const doc = await myDoc(id);
  const target = (await shareTargets()).find((t) => t.userId === input.userId);
  if (!target) throw new ApiError(422, 'You can share only with your agents and your agency’s managers.', undefined, 'INVALID_SHARE_TARGET');
  const current = doc.versions.find((v) => v.version === doc.currentVersion)!;
  if (!usable(current)) throw ApiError.conflict('This document can’t be shared until its security check is complete.', 'DOCUMENT_NOT_READY');
  const actor = await customerActor();
  const now = new Date();
  const { DocumentGrant } = tenantModels();
  // One live share per person and document: a new share replaces the previous one.
  await DocumentGrant.updateMany({ documentId: doc._id, 'grantee.userId': new Types.ObjectId(input.userId), purpose: 'share', status: 'active' }, { $set: { status: 'revoked', revokedAt: now, revokedBy: actor } });
  const grant = await DocumentGrant.create({
    documentId: doc._id,
    ownerCustomerId: doc.ownerCustomerId,
    versionNo: doc.currentVersion,
    grantee: { kind: 'member', userId: new Types.ObjectId(input.userId), name: target.name, role: target.role },
    permissions: { view: true, download: input.download },
    purpose: 'share',
    expiresAt: new Date(now.getTime() + input.expiresInDays * DAY),
    grantedAt: now,
  });
  await record({ ownerCustomerId: doc.ownerCustomerId, documentId: doc._id, action: 'grant_created', actor, versionNo: doc.currentVersion, grantId: grant._id });
  return grantShape(grant.toObject() as IDocumentGrant);
};

export const revokeGrant = async (grantId: string) => {
  const { customerId } = currentCustomer();
  const { DocumentGrant, DocumentRequest } = tenantModels();
  const grant = await DocumentGrant.findOne({ _id: new Types.ObjectId(grantId), ownerCustomerId: customerId });
  if (!grant) throw notFound('Share');
  if (grant.status === 'active') {
    const actor = await customerActor();
    grant.set({ status: 'revoked', revokedAt: new Date(), revokedBy: actor });
    await grant.save();
    if (grant.requestId) await DocumentRequest.updateOne({ _id: grant.requestId, status: { $in: ['Approved', 'Fulfilled'] } }, { $set: { status: 'Revoked' }, $push: { history: { at: new Date(), actor, to: 'Revoked' } } });
    await record({ ownerCustomerId: customerId, documentId: grant.documentId, action: 'grant_revoked', actor, grantId: grant._id });
  }
  return grantShape(grant.toObject() as IDocumentGrant);
};

export const myGrants = async () => {
  const { customerId } = currentCustomer();
  const grants = await tenantModels().DocumentGrant.find({ ownerCustomerId: customerId, status: 'active' }).sort({ grantedAt: -1 }).limit(200).lean();
  const live = grants.filter(isLive);
  const names = new Map((await tenantModels().VaultDocument.find({ _id: { $in: live.map((g) => g.documentId) }, status: 'active' }).select('name').lean()).map((d) => [d._id.toString(), d.name]));
  return live.filter((g) => names.has(g.documentId.toString())).map((g) => ({ ...grantShape(g as IDocumentGrant), documentName: names.get(g.documentId.toString()) }));
};

// ---------- document requests: customer side ----------

const requestShape = (r: IDocumentRequest) => {
  const expired = r.status === 'Pending' && r.expiresAt.getTime() <= Date.now();
  return {
    id: r._id.toString(),
    title: r.title,
    category: r.category,
    reason: r.reason,
    requestedBy: { name: r.requestedBy.name, role: r.requestedBy.role },
    requestedPermissions: r.requestedPermissions,
    accessDays: r.accessDays,
    relatedPolicyId: r.relatedPolicyId?.toString() ?? null,
    status: expired ? 'Expired' : r.status,
    expiresAt: r.expiresAt,
    response: r.response?.respondedAt ? { documentId: r.response.documentId?.toString() ?? null, version: r.response.versionNo ?? null, permissions: r.response.permissions ?? null, respondedAt: r.response.respondedAt, rejectReason: r.response.rejectReason ?? null } : null,
    history: r.history.map((h) => ({ at: h.at, by: h.actor.name, status: h.to, note: h.note ?? null })),
    createdAt: r.createdAt,
  };
};

export const myRequests = async (status?: string) => {
  const { customerId } = currentCustomer();
  const rows = await tenantModels().DocumentRequest.find({ customerId }).sort({ createdAt: -1 }).limit(200).lean();
  return rows.map((r) => requestShape(r as IDocumentRequest)).filter((r) => !status || (status === 'open' ? r.status === 'Pending' : r.status !== 'Pending'));
};

const myPendingRequest = async (id: string) => {
  const r = await tenantModels().DocumentRequest.findOne({ _id: new Types.ObjectId(id), customerId: currentCustomer().customerId });
  if (!r) throw notFound('Request');
  if (r.status !== 'Pending' || r.expiresAt.getTime() <= Date.now()) throw ApiError.conflict('This request can no longer be answered.', 'REQUEST_NOT_PENDING');
  return r;
};

export const myRequest = async (id: string) => {
  const r = await tenantModels().DocumentRequest.findOne({ _id: new Types.ObjectId(id), customerId: currentCustomer().customerId }).lean();
  if (!r) throw notFound('Request');
  return requestShape(r as IDocumentRequest);
};

/** The ONLY way a request leads to access: the customer approves with one of their documents. */
export const approveRequest = async (id: string, input: { documentId: string; download: boolean; accessDays?: number }) => {
  const req = await myPendingRequest(id);
  const doc = await myDoc(input.documentId);
  if (input.download && !req.requestedPermissions.download) throw new ApiError(422, 'You can give at most the access that was requested.', undefined, 'PERMISSIONS_EXCEED_REQUEST');
  const days = Math.min(input.accessDays ?? req.accessDays, req.accessDays);
  const current = doc.versions.find((v) => v.version === doc.currentVersion)!;
  if (!usable(current)) throw ApiError.conflict('This document can’t be shared until its security check is complete.', 'DOCUMENT_NOT_READY');
  const member = await Membership.findOne({ tenantId: getTenantId(), userId: req.requestedBy.userId, status: 'active' }).lean();
  if (!member) throw ApiError.conflict('The person who asked is no longer with the agency.', 'REQUEST_NOT_PENDING');
  const actor = await customerActor();
  const now = new Date();
  const { DocumentGrant, DocumentRequest } = tenantModels();
  let grant;
  try {
    grant = await DocumentGrant.create({
      documentId: doc._id,
      ownerCustomerId: doc.ownerCustomerId,
      versionNo: doc.currentVersion,
      grantee: { kind: 'member', userId: req.requestedBy.userId, name: req.requestedBy.name, role: req.requestedBy.role },
      permissions: { view: true, download: input.download },
      purpose: 'request',
      requestId: req._id,
      expiresAt: new Date(now.getTime() + days * DAY),
      grantedAt: now,
    });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw ApiError.conflict('This request was already answered.', 'REQUEST_NOT_PENDING');
    throw e;
  }
  const moved = await DocumentRequest.updateOne(
    { _id: req._id, status: 'Pending' },
    { $set: { status: 'Approved', response: { documentId: doc._id, versionNo: doc.currentVersion, grantId: grant._id, permissions: { view: true, download: input.download }, respondedAt: now, rejectReason: null } }, $push: { history: { at: now, actor, to: 'Approved' } } }
  );
  if (moved.modifiedCount !== 1) {
    await DocumentGrant.deleteOne({ _id: grant._id });
    throw ApiError.conflict('This request was already answered.', 'REQUEST_NOT_PENDING');
  }
  await record({ ownerCustomerId: doc.ownerCustomerId, documentId: doc._id, action: 'request_approved', actor, versionNo: doc.currentVersion, grantId: grant._id, requestId: req._id });
  return myRequest(id);
};

export const rejectRequest = async (id: string, reason?: string) => {
  const req = await myPendingRequest(id);
  const actor = await customerActor();
  const now = new Date();
  await tenantModels().DocumentRequest.updateOne({ _id: req._id, status: 'Pending' }, { $set: { status: 'Rejected', response: { respondedAt: now, rejectReason: reason ?? null } }, $push: { history: { at: now, actor, to: 'Rejected', note: reason ?? null } } });
  await record({ ownerCustomerId: req.customerId, action: 'request_rejected', actor, requestId: req._id });
  return myRequest(id);
};

// ---------- staff side ----------

const memberRole = () => (getContext()?.agentId ? 'agent' : 'staff');

export const createRequest = async (customerId: string, input: { title: string; category: VaultCategory; reason: string; download: boolean; accessDays: number; dueInDays: number; relatedPolicyId?: string | null }, userId: Types.ObjectId) => {
  await assertCustomerAccess(customerId);
  const customer = await tenantModels().Customer.findById(customerId).select('_id').lean();
  if (!customer) throw notFound('Customer');
  if (input.relatedPolicyId && !(await tenantModels().Policy.exists({ _id: new Types.ObjectId(input.relatedPolicyId), customerId: customer._id }))) throw ApiError.badRequest('Choose one of this customer’s policies.', 'POLICY_NOT_FOUND');
  const actor = await staffActor(userId, memberRole());
  const now = new Date();
  const req = await tenantModels().DocumentRequest.create({
    customerId: customer._id,
    requestedBy: { userId, name: actor.name, role: actor.role! },
    title: input.title,
    category: input.category,
    reason: input.reason,
    relatedPolicyId: input.relatedPolicyId ? new Types.ObjectId(input.relatedPolicyId) : null,
    requestedPermissions: { view: true, download: input.download },
    accessDays: input.accessDays,
    expiresAt: new Date(now.getTime() + input.dueInDays * DAY),
    history: [{ at: now, actor, to: 'Pending' }],
  });
  await record({ ownerCustomerId: customer._id, action: 'request_received', actor, requestId: req._id });
  await Notifications.notify(customer._id, 'document_request', { category: input.category, requester: actor.name }, { kind: 'document_request', id: req._id });
  return staffRequestShape(req.toObject() as IDocumentRequest);
};

const staffRequestShape = (r: IDocumentRequest, documentName?: string | null) => ({ ...requestShape(r), customerId: r.customerId.toString(), requestedByUserId: r.requestedBy.userId.toString(), grantId: r.response?.grantId?.toString() ?? null, documentName: documentName ?? null });

/** Requests the member may see: agents their own and those of customers they can see; staff all. */
export const staffRequests = async (q: { customerId?: string; status?: string }, userId: Types.ObjectId) => {
  const filter: Record<string, unknown> = {};
  if (q.customerId) {
    await assertCustomerAccess(q.customerId);
    filter.customerId = new Types.ObjectId(q.customerId);
  } else {
    const ids = await accessibleCustomerIds();
    if (ids) filter.$or = [{ customerId: { $in: ids } }, { 'requestedBy.userId': userId }];
  }
  if (q.status === 'open') filter.status = 'Pending';
  const rows = await tenantModels().DocumentRequest.find(filter).sort({ createdAt: -1 }).limit(300).lean();
  const docs = new Map((await tenantModels().VaultDocument.find({ _id: { $in: ids(rows.map((r) => r.response?.documentId)) } }).select('name').lean()).map((d) => [d._id.toString(), d.name]));
  return rows.map((r) => staffRequestShape(r as IDocumentRequest, r.response?.documentId ? docs.get(r.response.documentId.toString()) : null));
};

const staffRequest = async (id: string, userId: Types.ObjectId, canManage: boolean) => {
  const r = await tenantModels().DocumentRequest.findById(id);
  if (!r) throw notFound('Request');
  await assertCustomerAccess(r.customerId).catch(() => {
    throw notFound('Request');
  });
  if (!r.requestedBy.userId.equals(userId) && !canManage) throw ApiError.forbidden('Only the person who asked can change this request.', 'PERMISSION_DENIED');
  return r;
};

export const cancelRequest = async (id: string, userId: Types.ObjectId, canManage: boolean) => {
  const r = await staffRequest(id, userId, canManage);
  if (r.status !== 'Pending') throw ApiError.conflict('Only a pending request can be cancelled.', 'REQUEST_NOT_PENDING');
  const actor = await staffActor(userId, memberRole());
  await tenantModels().DocumentRequest.updateOne({ _id: r._id, status: 'Pending' }, { $set: { status: 'Cancelled' }, $push: { history: { at: new Date(), actor, to: 'Cancelled' } } });
  await record({ ownerCustomerId: r.customerId, action: 'request_cancelled', actor, requestId: r._id });
  await Notifications.notify(r.customerId, 'document_request_cancelled', { category: r.category }, { kind: 'document_request', id: r._id });
  return { cancelled: true };
};

export const fulfilRequest = async (id: string, userId: Types.ObjectId, canManage: boolean) => {
  const r = await staffRequest(id, userId, canManage);
  if (r.status !== 'Approved') throw ApiError.conflict('Only an approved request can be marked as fulfilled.', 'REQUEST_NOT_APPROVED');
  const actor = await staffActor(userId, memberRole());
  await tenantModels().DocumentRequest.updateOne({ _id: r._id, status: 'Approved' }, { $set: { status: 'Fulfilled' }, $push: { history: { at: new Date(), actor, to: 'Fulfilled' } } });
  await record({ ownerCustomerId: r.customerId, documentId: r.response?.documentId ?? null, action: 'request_fulfilled', actor, versionNo: r.response?.versionNo ?? null, grantId: r.response?.grantId ?? null, requestId: r._id });
  await Notifications.notify(r.customerId, 'document_request_fulfilled', { category: r.category }, { kind: 'document_request', id: r._id });
  return { fulfilled: true };
};

/** Does this grant authorize the current member? (grant + relationship, re-checked on every access) */
const grantAllows = async (g: IDocumentGrant, userId: Types.ObjectId, permissions: readonly string[]) => {
  if (!isLive(g)) return false;
  if (g.grantee.kind === 'member' && !g.grantee.userId?.equals(userId)) return false;
  if (g.grantee.kind === 'agency' && !permissions.includes('customerRequests.read')) return false;
  try {
    await assertCustomerAccess(g.ownerCustomerId);
  } catch {
    return false;
  }
  return true;
};

/** Documents shared with this member (optionally of one customer). */
export const sharedWithMe = async (userId: Types.ObjectId, permissions: readonly string[], customerId?: string) => {
  if (customerId) await assertCustomerAccess(customerId);
  const filter: Record<string, unknown> = { status: 'active', $or: [{ 'grantee.userId': userId }, ...(permissions.includes('customerRequests.read') ? [{ 'grantee.kind': 'agency' }] : [])] };
  if (customerId) filter.ownerCustomerId = new Types.ObjectId(customerId);
  const grants = (await tenantModels().DocumentGrant.find(filter).sort({ grantedAt: -1 }).limit(300).lean()) as IDocumentGrant[];
  const allowed: IDocumentGrant[] = [];
  for (const g of grants) if (await grantAllows(g, userId, permissions)) allowed.push(g);
  const docs = new Map((await tenantModels().VaultDocument.find({ _id: { $in: allowed.map((g) => g.documentId) }, status: 'active' }).lean()).map((d) => [d._id.toString(), d as IVaultDocument]));
  const customers = new Map((await tenantModels().Customer.find({ _id: { $in: allowed.map((g) => g.ownerCustomerId) } }).select('name').lean()).map((c) => [c._id.toString(), c.name]));
  return allowed
    .filter((g) => docs.has(g.documentId.toString()))
    .map((g) => {
      const d = docs.get(g.documentId.toString())!;
      const v = d.versions.find((x) => x.version === g.versionNo);
      return { grantId: g._id.toString(), documentName: d.name, category: d.category, customerId: g.ownerCustomerId.toString(), customerName: customers.get(g.ownerCustomerId.toString()) ?? '', version: g.versionNo, mimeType: v?.mimeType ?? null, sizeBytes: v?.sizeBytes ?? null, permissions: g.permissions, purpose: g.purpose, expiresAt: g.expiresAt ?? null, grantedAt: g.grantedAt };
    });
};

/** Staff opening a shared document: grant + relationship + action permission, every time. */
export const openShared = async (grantId: string, disposition: 'inline' | 'attachment', userId: Types.ObjectId, permissions: readonly string[]) => {
  const g = (await tenantModels().DocumentGrant.findById(grantId).lean()) as IDocumentGrant | null;
  if (!g || !(await grantAllows(g, userId, permissions))) {
    if (g) await record({ ownerCustomerId: g.ownerCustomerId, documentId: g.documentId, action: 'access_denied', actor: await staffActor(userId, memberRole()), grantId: g._id });
    throw notFound();
  }
  if (disposition === 'attachment' && !g.permissions.download) throw ApiError.forbidden('This document was shared for viewing only.', 'PERMISSION_DENIED');
  const doc = (await tenantModels().VaultDocument.findOne({ _id: g.documentId, status: 'active' }).lean()) as IVaultDocument | null;
  const v = doc?.versions.find((x) => x.version === g.versionNo && !x.removedAt);
  if (!doc || !v) throw notFound();
  return stream(doc, v, disposition, await staffActor(userId, memberRole()), g._id);
};

export const storageKeyOf = LocalVaultStore.keyOf;
