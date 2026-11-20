/**
 * Customer requests (Phase 5) and claim assistance (Phase 7).
 *
 * Customer side (customerContext; always limited to the linked customer):
 *   createRequest / myRequests / myRequest / cancelRequest
 *   createAssistance / myAssistance / myAssistanceOne / replyAssistance / cancelAssistance
 * Staff side (tenantContext; customerRequests.read / .manage; agents only for customers they can see):
 *   staffRequests / decideRequest (approve applies the change with the EXISTING CustomerService /
 *   FamilyGroupService rules, reject keeps everything unchanged)
 *   staffAssistance / staffAssistanceOne / updateAssistance / messageAssistance
 * Nothing in the agency's customer, family, policy or claim records changes because of a customer
 * request until a staff member approves it. Claim assistance never touches Claim records; staff may
 * link a claim they recorded with the existing claims module.
 */
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { normalizeName } from '../../../core/validation/contact.js';
import { assertCustomerAccess, accessibleCustomerIds } from '../customers/customerAccess.js';
import * as CustomerService from '../customers/customer.service.js';
import * as FamilyGroupService from '../familyGroups/familyGroup.service.js';
import { User } from '../../platform/users/user.model.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { currentCustomer } from '../../customer/currentCustomer.js';
import * as Notifications from './notifications.service.js';
import { ClaimAssistAttachment, ClaimAssistStatus, CustomerRequestType, IClaimAssistanceRequest, ICustomerRequest } from './customerRequests.models.js';

const notFound = (what = 'Request') => ApiError.notFound(`${what} not found`);
const dateOnly = (d?: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

const customerActor = async () => {
  const { customerId } = currentCustomer();
  const c = await tenantModels().Customer.findById(customerId).select('name').lean();
  return { kind: 'customer' as const, id: customerId, name: c?.name ?? 'Customer' };
};
const staffActor = async (userId: Types.ObjectId) => ({ kind: 'staff' as const, id: userId, name: (await User.findById(userId).select('name').lean())?.name ?? 'Staff' });

const audit = (userId: Types.ObjectId, action: string, id: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({ actor: { kind: 'user', id: userId.toString() }, action, resourceType: 'Customer', resourceId: id.toString(), metadata: { tenantId: getContext()?.tenantId?.toString(), ...metadata } }).catch(() => undefined);

// ======================= customer requests (profile / family) =======================

export type RequestInput =
  | { type: 'profile_update'; payload: { name?: string; email?: string; phone?: string; dateOfBirth?: string; gender?: 'Male' | 'Female' | 'Other'; address?: { street?: string; city?: string; state?: string; zipCode?: string } }; note?: string }
  | { type: 'family_add'; familyGroupId?: string | null; payload: { name: string; relationship: string; gender?: 'Male' | 'Female' | 'Other' | null; dateOfBirth?: string | null }; note?: string }
  | { type: 'family_remove'; familyGroupId: string; memberId: string; payload?: Record<string, never>; note?: string }
  | { type: 'relationship_correction'; familyGroupId: string; memberId: string; payload: { relationship: string }; note?: string };

const myGroup = async (familyGroupId: string) => {
  const { customerId } = currentCustomer();
  const g = await tenantModels().FamilyGroup.findOne({ _id: new Types.ObjectId(familyGroupId), 'members.customerId': customerId }).lean();
  if (!g) throw notFound('Family group');
  return g;
};

const requestShape = (r: ICustomerRequest) => ({
  id: r._id.toString(),
  type: r.type,
  familyGroupId: r.familyGroupId?.toString() ?? null,
  memberId: r.memberId?.toString() ?? null,
  payload: r.payload,
  current: r.current ?? null,
  note: r.note ?? null,
  status: r.status,
  decision: r.decision?.at ? { by: r.decision.by.name, at: r.decision.at, reason: r.decision.reason ?? null } : null,
  history: r.history.map((h) => ({ at: h.at, by: h.actor.name, status: h.to, note: h.note ?? null })),
  createdAt: r.createdAt,
});

export const createRequest = async (input: RequestInput) => {
  const { customerId } = currentCustomer();
  const actor = await customerActor();
  let familyGroupId: Types.ObjectId | null = null;
  let memberId: Types.ObjectId | null = null;
  let current: Record<string, unknown> | null = null;
  let dedupeKey: string;
  switch (input.type) {
    case 'profile_update': {
      const c = await tenantModels().Customer.findById(customerId).select('name email phone dateOfBirth gender address').lean();
      current = { name: c?.name, email: c?.email ?? null, phone: c?.phone ?? null, dateOfBirth: dateOnly(c?.dateOfBirth), gender: c?.gender ?? null, address: c?.address ?? null };
      dedupeKey = 'profile';
      break;
    }
    case 'family_add': {
      if (input.familyGroupId) familyGroupId = (await myGroup(input.familyGroupId))._id;
      dedupeKey = `add:${normalizeName(input.payload.name)}`;
      break;
    }
    case 'family_remove':
    case 'relationship_correction': {
      const g = await myGroup(input.familyGroupId);
      const m = g.members.find((x) => x._id.equals(input.memberId));
      if (!m) throw notFound('Family member');
      if (m.customerId?.equals(customerId) && input.type === 'family_remove') throw ApiError.badRequest('You can’t remove yourself from your family group.', 'CANNOT_REMOVE_SELF');
      if (input.type === 'relationship_correction' && m.relationship === input.payload.relationship) throw ApiError.badRequest('That is already the recorded relationship.', 'NO_CHANGE');
      familyGroupId = g._id;
      memberId = m._id;
      current = { name: m.name, relationship: m.relationship };
      dedupeKey = `${input.type === 'family_remove' ? 'remove' : 'rel'}:${m._id}`;
      break;
    }
  }
  try {
    const r = await tenantModels().CustomerRequest.create({ customerId, type: input.type, familyGroupId, memberId, payload: input.payload ?? {}, current, note: input.note ?? null, dedupeKey, history: [{ at: new Date(), actor, to: 'Pending' }] });
    return requestShape(r.toObject() as ICustomerRequest);
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw ApiError.conflict('You already have a pending request for this. Wait for your agency to review it, or cancel it.', 'DUPLICATE_REQUEST');
    throw e;
  }
};

export const myRequests = async () => (await tenantModels().CustomerRequest.find({ customerId: currentCustomer().customerId }).sort({ createdAt: -1 }).limit(200).lean()).map((r) => requestShape(r as ICustomerRequest));

export const myRequest = async (id: string) => {
  const r = await tenantModels().CustomerRequest.findOne({ _id: new Types.ObjectId(id), customerId: currentCustomer().customerId }).lean();
  if (!r) throw notFound();
  return requestShape(r as ICustomerRequest);
};

export const cancelRequest = async (id: string) => {
  const actor = await customerActor();
  const r = await tenantModels().CustomerRequest.findOneAndUpdate(
    { _id: new Types.ObjectId(id), customerId: currentCustomer().customerId, status: 'Pending' },
    { $set: { status: 'Cancelled' }, $push: { history: { at: new Date(), actor, to: 'Cancelled' } } },
    { returnDocument: 'after' }
  ).lean();
  if (!r) throw ApiError.conflict('Only a pending request can be cancelled.', 'REQUEST_NOT_PENDING');
  return requestShape(r as ICustomerRequest);
};

// ---- staff ----

export const staffRequests = async (q: { status?: string; type?: CustomerRequestType; customerId?: string }) => {
  const filter: Record<string, unknown> = {};
  if (q.customerId) {
    await assertCustomerAccess(q.customerId);
    filter.customerId = new Types.ObjectId(q.customerId);
  } else {
    const ids = await accessibleCustomerIds();
    if (ids) filter.customerId = { $in: ids };
  }
  if (q.status === 'open') filter.status = 'Pending';
  else if (q.status === 'closed') filter.status = { $ne: 'Pending' };
  if (q.type) filter.type = q.type;
  const rows = await tenantModels().CustomerRequest.find(filter).sort({ status: 1, createdAt: -1 }).limit(300).lean();
  const names = new Map((await tenantModels().Customer.find({ _id: { $in: rows.map((r) => r.customerId) } }).select('name').lean()).map((c) => [c._id.toString(), c.name]));
  const groups = new Map((await tenantModels().FamilyGroup.find({ _id: { $in: rows.map((r) => r.familyGroupId).filter((x): x is Types.ObjectId => !!x) } }).select('name').lean()).map((g) => [g._id.toString(), g.name]));
  return rows.map((r) => ({ ...requestShape(r as ICustomerRequest), customerId: r.customerId.toString(), customerName: names.get(r.customerId.toString()) ?? '', familyGroupName: r.familyGroupId ? groups.get(r.familyGroupId.toString()) ?? null : null }));
};

/** Approve (apply with the existing services) or reject (nothing changes). */
export const decideRequest = async (id: string, decision: { approve: boolean; reason?: string }, userId: Types.ObjectId, permissions: readonly string[]) => {
  const r = await tenantModels().CustomerRequest.findById(id);
  if (!r) throw notFound();
  await assertCustomerAccess(r.customerId).catch(() => {
    throw notFound();
  });
  if (r.status !== 'Pending') throw ApiError.conflict('This request was already decided.', 'REQUEST_NOT_PENDING');
  const family = r.type !== 'profile_update';
  if (decision.approve && family && !permissions.includes('familyGroups.manage')) throw ApiError.forbidden('Approving family changes needs familyGroups.manage.', 'PERMISSION_REQUIRED');
  if (decision.approve && !family && !permissions.includes('customers.update')) throw ApiError.forbidden('Approving profile changes needs customers.update.', 'PERMISSION_REQUIRED');
  if (decision.approve) await apply(r, userId);
  const actor = await staffActor(userId);
  const to = decision.approve ? 'Approved' : 'Rejected';
  const saved = await tenantModels().CustomerRequest.findOneAndUpdate(
    { _id: r._id, status: 'Pending' },
    { $set: { status: to, decision: { by: actor, at: new Date(), reason: decision.reason ?? null } }, $push: { history: { at: new Date(), actor, to, note: decision.reason ?? null } } },
    { returnDocument: 'after' }
  ).lean();
  if (!saved) throw ApiError.conflict('This request was already decided.', 'REQUEST_NOT_PENDING');
  await audit(userId, `customer.request.${to.toLowerCase()}`, r.customerId, { requestId: r._id.toString(), type: r.type });
  await Notifications.notify(r.customerId, decision.approve ? 'customer_request_approved' : 'customer_request_rejected', { requestType: r.type }, { kind: 'customer_request', id: r._id });
  return requestShape(saved as ICustomerRequest);
};

const apply = async (r: ICustomerRequest, userId: Types.ObjectId) => {
  const p = r.payload as Record<string, unknown>;
  switch (r.type) {
    case 'profile_update':
      await CustomerService.update(r.customerId.toString(), p as never, userId);
      return;
    case 'family_add': {
      const member = { name: String(p.name), relationship: p.relationship, gender: p.gender ?? null, dateOfBirth: p.dateOfBirth ?? null };
      if (r.familyGroupId) {
        await FamilyGroupService.addMember(r.familyGroupId.toString(), member as never, userId);
        return;
      }
      // No family group yet: the agency's usual household, with the customer as "Self".
      const c = (await tenantModels().Customer.findById(r.customerId).select('name').lean())!;
      const surname = c.name.trim().split(/\s+/).pop() ?? c.name;
      await FamilyGroupService.create({ name: `${surname} Family`, members: [{ name: c.name, relationship: 'Self', customerId: r.customerId.toString() }, member] } as never, userId);
      return;
    }
    case 'family_remove':
      await FamilyGroupService.removeMember(r.familyGroupId!.toString(), r.memberId!.toString(), userId);
      return;
    case 'relationship_correction': {
      const g = await tenantModels().FamilyGroup.findById(r.familyGroupId).lean();
      const m = g?.members.find((x) => x._id.equals(r.memberId!));
      if (!g || !m) throw ApiError.conflict('This family member no longer exists.', 'MEMBER_GONE');
      await FamilyGroupService.updateMember(g._id.toString(), m._id.toString(), { name: m.name, relationship: p.relationship, gender: m.gender ?? null, dateOfBirth: m.dateOfBirth ?? null, mobile: m.mobile ?? null, email: m.email ?? null, customerId: m.customerId?.toString() ?? null, notes: m.notes ?? null } as never, userId);
      return;
    }
  }
};

// ======================= claim assistance =======================

const newReference = () => {
  const d = new Date();
  return `CA-${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
};

const assistShape = (a: IClaimAssistanceRequest, policy?: { policyNumber: string; type: string; insurer: string } | null) => ({
  id: a._id.toString(),
  reference: a.reference,
  policy: policy ? { id: a.policyId.toString(), policyNumber: policy.policyNumber, type: policy.type, insurer: policy.insurer } : { id: a.policyId.toString() },
  claimType: a.claimType,
  incidentDate: dateOnly(a.incidentDate),
  description: a.description,
  estimatedAmountPaise: a.estimatedAmountPaise ?? null,
  status: a.status,
  open: !['Closed', 'Cancelled'].includes(a.status),
  awaitingCustomer: a.status === 'InfoRequested',
  linkedClaimId: a.linkedClaimId?.toString() ?? null,
  messages: a.messages.map((m) => ({ id: m._id.toString(), at: m.at, from: { kind: m.from.kind, name: m.from.name }, text: m.text, requestsInfo: m.requestsInfo, attachments: m.attachments.map((x) => ({ documentId: x.documentId.toString(), name: x.name, version: x.versionNo, grantId: x.grantId.toString() })) })),
  history: a.history.map((h) => ({ at: h.at, by: h.actor.name, status: h.to, note: h.note ?? null })),
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
});

/** Customer attaches vault documents: each becomes an explicit grant to the agency team of THIS request. */
const attach = async (assistId: Types.ObjectId, documentIds: string[], actor: { kind: 'customer'; id: Types.ObjectId; name: string }): Promise<ClaimAssistAttachment[]> => {
  const { customerId } = currentCustomer();
  const { VaultDocument, DocumentGrant, DocumentActivity } = tenantModels();
  const out: ClaimAssistAttachment[] = [];
  for (const id of [...new Set(documentIds)].slice(0, 10)) {
    const doc = await VaultDocument.findOne({ _id: new Types.ObjectId(id), ownerCustomerId: customerId, status: 'active' }).lean();
    if (!doc) throw ApiError.badRequest('Attach documents from your own vault.', 'DOCUMENT_NOT_FOUND');
    const v = doc.versions.find((x) => x.version === doc.currentVersion)!;
    if (v.scanStatus === 'infected' || v.scanStatus === 'pending' || v.scanStatus === 'error') throw ApiError.conflict('A document is still being checked or was blocked.', 'DOCUMENT_NOT_READY');
    const now = new Date();
    const grant = await DocumentGrant.create({
      documentId: doc._id,
      ownerCustomerId: customerId,
      versionNo: doc.currentVersion,
      grantee: { kind: 'agency', claimAssistanceId: assistId, name: 'Agency claims team', role: 'agency' },
      permissions: { view: true, download: true },
      purpose: 'claim_assistance',
      grantedAt: now,
    });
    await DocumentActivity.create({ ownerCustomerId: customerId, documentId: doc._id, action: 'grant_created', actor: { ...actor, role: 'customer' }, versionNo: doc.currentVersion, grantId: grant._id, at: now });
    out.push({ documentId: doc._id, versionNo: doc.currentVersion, grantId: grant._id, name: doc.name });
  }
  return out;
};

const policyRef = (id: Types.ObjectId) => tenantModels().Policy.findById(id).select('policyNumber type insurer').lean();

export const createAssistance = async (input: { policyId: string; claimType: IClaimAssistanceRequest['claimType']; incidentDate: string; description: string; estimatedAmountPaise?: number | null; documentIds?: string[] }) => {
  const { customerId } = currentCustomer();
  const policy = await tenantModels().Policy.findOne({ _id: new Types.ObjectId(input.policyId), customerId, status: { $in: ['Active', 'Expired', 'Lapsed'] } }).select('agentId policyNumber type insurer').lean();
  if (!policy) throw ApiError.badRequest('Choose one of your policies.', 'POLICY_NOT_FOUND');
  if (new Date(input.incidentDate).getTime() > Date.now()) throw ApiError.badRequest('The incident date can’t be in the future.', 'INVALID_DATE');
  const actor = await customerActor();
  const _id = new Types.ObjectId();
  const attachments = await attach(_id, input.documentIds ?? [], actor);
  const now = new Date();
  for (let i = 0; i < 3; i++) {
    try {
      const a = await tenantModels().ClaimAssistanceRequest.create({
        _id,
        reference: newReference(),
        customerId,
        policyId: policy._id,
        claimType: input.claimType,
        incidentDate: new Date(input.incidentDate),
        description: input.description,
        estimatedAmountPaise: input.estimatedAmountPaise ?? null,
        assignedAgentId: policy.agentId ?? null,
        messages: attachments.length ? [{ at: now, from: actor, text: '', attachments, requestsInfo: false }] : [],
        history: [{ at: now, actor, to: 'Submitted' }],
      });
      return assistShape(a.toObject() as IClaimAssistanceRequest, policy);
    } catch (e) {
      if ((e as { code?: number; keyPattern?: Record<string, unknown> }).code === 11000 && (e as { keyPattern?: Record<string, unknown> }).keyPattern?.reference) continue;
      throw e;
    }
  }
  throw ApiError.internal('Could not create the request.');
};

export const myAssistance = async () => {
  const rows = await tenantModels().ClaimAssistanceRequest.find({ customerId: currentCustomer().customerId }).sort({ createdAt: -1 }).limit(100).lean();
  const policies = new Map((await tenantModels().Policy.find({ _id: { $in: rows.map((r) => r.policyId) } }).select('policyNumber type insurer').lean()).map((p) => [p._id.toString(), p]));
  return rows.map((r) => assistShape(r as IClaimAssistanceRequest, policies.get(r.policyId.toString())));
};

const myAssist = async (id: string) => {
  const a = await tenantModels().ClaimAssistanceRequest.findOne({ _id: new Types.ObjectId(id), customerId: currentCustomer().customerId });
  if (!a) throw notFound();
  return a;
};

export const myAssistanceOne = async (id: string) => {
  const a = await myAssist(id);
  return assistShape(a.toObject() as IClaimAssistanceRequest, await policyRef(a.policyId));
};

export const replyAssistance = async (id: string, input: { text: string; documentIds?: string[] }) => {
  const a = await myAssist(id);
  if (['Closed', 'Cancelled'].includes(a.status)) throw ApiError.conflict('This request is closed.', 'REQUEST_CLOSED');
  const actor = await customerActor();
  const attachments = await attach(a._id, input.documentIds ?? [], actor);
  if (!input.text.trim() && !attachments.length) throw ApiError.badRequest('Write a message or attach a document.', 'EMPTY_MESSAGE');
  const now = new Date();
  const back = a.status === 'InfoRequested';
  await tenantModels().ClaimAssistanceRequest.updateOne(
    { _id: a._id },
    { $push: { messages: { at: now, from: actor, text: input.text.trim(), attachments, requestsInfo: false }, ...(back ? { history: { at: now, actor, to: 'InReview', note: 'Customer replied' } } : {}) }, ...(back ? { $set: { status: 'InReview' } } : {}) }
  );
  return myAssistanceOne(id);
};

export const cancelAssistance = async (id: string) => {
  const a = await myAssist(id);
  if (['Closed', 'Cancelled', 'ClaimRegistered'].includes(a.status)) throw ApiError.conflict('This request can no longer be cancelled.', 'REQUEST_CLOSED');
  const actor = await customerActor();
  await tenantModels().ClaimAssistanceRequest.updateOne({ _id: a._id }, { $set: { status: 'Cancelled' }, $push: { history: { at: new Date(), actor, to: 'Cancelled' } } });
  await tenantModels().DocumentGrant.updateMany({ 'grantee.claimAssistanceId': a._id, status: 'active' }, { $set: { status: 'revoked', revokedAt: new Date(), revokedBy: { ...actor, role: 'customer' } } });
  return myAssistanceOne(id);
};

// ---- staff ----

const assistScope = async (): Promise<Record<string, unknown>> => {
  const ids = await accessibleCustomerIds();
  return ids ? { customerId: { $in: ids } } : {};
};

export const staffAssistance = async (q: { status?: string; customerId?: string }) => {
  const filter: Record<string, unknown> = { ...(await assistScope()) };
  if (q.customerId) {
    await assertCustomerAccess(q.customerId);
    filter.customerId = new Types.ObjectId(q.customerId);
  }
  if (q.status === 'open') filter.status = { $nin: ['Closed', 'Cancelled'] };
  else if (q.status === 'closed') filter.status = { $in: ['Closed', 'Cancelled'] };
  const rows = await tenantModels().ClaimAssistanceRequest.find(filter).sort({ updatedAt: -1 }).limit(300).lean();
  const [policies, customers] = await Promise.all([
    tenantModels().Policy.find({ _id: { $in: rows.map((r) => r.policyId) } }).select('policyNumber type insurer').lean(),
    tenantModels().Customer.find({ _id: { $in: rows.map((r) => r.customerId) } }).select('name').lean(),
  ]);
  const pm = new Map(policies.map((p) => [p._id.toString(), p]));
  const cm = new Map(customers.map((c) => [c._id.toString(), c.name]));
  return rows.map((r) => ({ ...assistShape(r as IClaimAssistanceRequest, pm.get(r.policyId.toString())), customerId: r.customerId.toString(), customerName: cm.get(r.customerId.toString()) ?? '' }));
};

const staffAssist = async (id: string) => {
  const a = await tenantModels().ClaimAssistanceRequest.findById(id);
  if (!a) throw notFound();
  await assertCustomerAccess(a.customerId).catch(() => {
    throw notFound();
  });
  return a;
};

export const staffAssistanceOne = async (id: string) => {
  const a = await staffAssist(id);
  const c = await tenantModels().Customer.findById(a.customerId).select('name').lean();
  return { ...assistShape(a.toObject() as IClaimAssistanceRequest, await policyRef(a.policyId)), customerId: a.customerId.toString(), customerName: c?.name ?? '' };
};

const STAFF_TRANSITIONS: Record<ClaimAssistStatus, ClaimAssistStatus[]> = {
  Submitted: ['InReview', 'InfoRequested', 'ClaimRegistered', 'Closed'],
  InReview: ['InfoRequested', 'ClaimRegistered', 'Closed'],
  InfoRequested: ['InReview', 'ClaimRegistered', 'Closed'],
  ClaimRegistered: ['Closed'],
  Closed: [],
  Cancelled: [],
};

export const updateAssistance = async (id: string, input: { status: ClaimAssistStatus; note?: string; linkedClaimId?: string | null }, userId: Types.ObjectId) => {
  const a = await staffAssist(id);
  if (!STAFF_TRANSITIONS[a.status].includes(input.status)) throw ApiError.conflict(`A request that is ${a.status} can’t move to ${input.status}.`, 'INVALID_TRANSITION');
  let linked: Types.ObjectId | null = a.linkedClaimId ?? null;
  if (input.linkedClaimId) {
    const claim = await tenantModels().Claim.findOne({ _id: new Types.ObjectId(input.linkedClaimId), customerId: a.customerId, policyId: a.policyId }).select('_id').lean();
    if (!claim) throw ApiError.badRequest('Link a claim recorded for this customer’s policy.', 'CLAIM_NOT_FOUND');
    linked = claim._id;
  }
  const actor = await staffActor(userId);
  const now = new Date();
  await tenantModels().ClaimAssistanceRequest.updateOne(
    { _id: a._id, status: a.status },
    {
      $set: { status: input.status, linkedClaimId: linked },
      $push: { history: { at: now, actor, to: input.status, note: input.note ?? null }, ...(input.note ? { messages: { at: now, from: actor, text: input.note, attachments: [], requestsInfo: input.status === 'InfoRequested' } } : {}) },
    }
  );
  // Closing ends the agency team's access to the attached documents.
  if (input.status === 'Closed') await tenantModels().DocumentGrant.updateMany({ 'grantee.claimAssistanceId': a._id, status: 'active' }, { $set: { status: 'revoked', revokedAt: now, revokedBy: { ...actor, role: 'staff' } } });
  await audit(userId, 'customer.claim_assistance.status', a.customerId, { id: a._id.toString(), to: input.status });
  await Notifications.notify(a.customerId, 'claim_assist_update', { reference: a.reference, status: input.status }, { kind: 'claim_assistance', id: a._id });
  return staffAssistanceOne(id);
};

export const messageAssistance = async (id: string, input: { text: string; requestInfo: boolean }, userId: Types.ObjectId) => {
  const a = await staffAssist(id);
  if (['Closed', 'Cancelled'].includes(a.status)) throw ApiError.conflict('This request is closed.', 'REQUEST_CLOSED');
  const actor = await staffActor(userId);
  const now = new Date();
  const ask = input.requestInfo && a.status !== 'InfoRequested' && a.status !== 'ClaimRegistered';
  await tenantModels().ClaimAssistanceRequest.updateOne(
    { _id: a._id },
    { $push: { messages: { at: now, from: actor, text: input.text, attachments: [], requestsInfo: input.requestInfo }, ...(ask ? { history: { at: now, actor, to: 'InfoRequested' } } : {}) }, ...(ask ? { $set: { status: 'InfoRequested' } } : {}) }
  );
  await Notifications.notify(a.customerId, 'claim_assist_message', { reference: a.reference }, { kind: 'claim_assistance', id: a._id });
  return staffAssistanceOne(id);
};
