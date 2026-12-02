/**
 * Customer business logic for the current tenant: create (with plan-limit check), list with
 * search and paging, profile, update, duplicates, merge and delete.
 *
 * Models come from tenantModels(): the tenant's own database (READY) or the shared legacy
 * collection (LEGACY_SHARED), chosen by tenantContext from the verified token and membership.
 * tenantScopePlugin still filters by tenantId as a second layer. Creator names are looked up in
 * the platform database (attachUsers), not populated across databases.
 *
 * Agents (customerAccess.ts): see and change only their own customers and the customers of the
 * policies they can see; a customer they create is theirs (ownerAgentId). They can update contact
 * and profile details; renaming the customer (the policyholder's name on its policies) is only for
 * customers they own. They can't delete or merge customers.
 * Editing a customer never changes a policy's insured persons or nominee (stored on the policy).
 * A masked mobile number never replaces a full one on update (the full number is kept).
 * Merging (customers.delete) moves the policies, claims, family memberships and portal links of
 * one customer to another and removes it; it is audited and never done automatically.
 *
 * There is no tenantId parameter on purpose: the context decides.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { mobileKeys, parseMobile } from '../../../core/validation/contact.js';
import * as TenantService from '../../platform/tenants/tenant.service.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { currentAgentId } from '../policies/policyAccess.js';
import { ICustomer } from './customer.model.js';
import { CreateCustomerInput, UpdateCustomerInput, ListCustomersQuery } from './customer.validation.js';
import { assertCustomerAccess, customerScope, newOwner, ownsCustomer } from './customerAccess.js';
import { findDuplicates } from './customerMatch.js';
import { ensureCodes } from '../codes/codes.js';
import { findAgentEntry } from '../agents/agent.directory.js';
import * as CustomerLinkService from '../../platform/customerAccounts/customerLink.service.js';
import * as CustomerInvitationService from '../../platform/customerAccounts/customerInvitation.service.js';

const assertId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid customer id.');
};

const audit = (actor: Types.ObjectId, action: string, id: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({ actor: { kind: 'user', id: actor.toString() }, action: `tenant.customer.${action}`, resourceType: 'Customer', resourceId: id.toString(), metadata: { tenantId: getTenantId()?.toString(), ...metadata } });

/** The agent staff chose as the customer's owner: an active agent of this company (null: the company). */
const chosenOwner = async (agentId: string | null | undefined): Promise<Types.ObjectId | null | undefined> => {
  if (agentId === undefined) return undefined;
  if (agentId === null) return null;
  if (currentAgentId()) throw ApiError.forbidden('Only your company can choose the agent of a customer.', 'CUSTOMER_FIELD_LOCKED');
  const agent = await findAgentEntry(new Types.ObjectId(agentId));
  if (!agent) throw ApiError.badRequest('That agent was not found.', 'AGENT_NOT_FOUND');
  if (agent.status !== 'active') throw ApiError.badRequest(`${agent.name} is inactive; choose an active agent.`, 'AGENT_INACTIVE');
  return agent.id;
};

/** Only the last 4 digits of an Aadhaar number are kept ('' removes them). */
const aadhaarFields = (aadhaar?: string) => (aadhaar === undefined ? {} : { aadhaarLast4: aadhaar ? aadhaar.slice(-4) : null });

export const create = async (rawInput: CreateCustomerInput, userId: Types.ObjectId): Promise<ICustomer> => {
  const { Customer } = tenantModels();
  const { agentId, aadhaar, ...input } = rawInput;
  const chosen = await chosenOwner(agentId);
  const email = input.email ? input.email.toLowerCase() : undefined;
  if (email && (await Customer.exists({ email }))) throw ApiError.conflict('Customer with this email already exists.');
  if (input.pan && (await Customer.exists({ pan: input.pan }))) throw ApiError.conflict('Another customer already has this PAN.', 'DUPLICATE_PAN');

  const tenantId = getTenantId()!;
  await TenantService.consumeQuota(tenantId, 'customers');
  try {
    const customer = await Customer.create({
      ...input,
      email,
      dateOfBirth: input.dateOfBirth ? new Date(input.dateOfBirth) : undefined,
      ...aadhaarFields(aadhaar),
      ownerAgentId: newOwner() ?? chosen ?? null,
      createdBy: userId,
    });
    await audit(userId, 'created', customer._id, { byAgent: !!newOwner() });
    return customer.toJSON() as ICustomer;
  } catch (error) {
    await TenantService.releaseQuota(tenantId, 'customers');
    throw error;
  }
};

export const list = async (q: ListCustomersQuery) => {
  await ensureCodes();
  const { Customer } = tenantModels();
  const filter: Record<string, unknown> = { ...(await customerScope()) };
  if (q.status) filter.status = q.status;
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }, { code: rx }];
  }

  const skip = (q.page - 1) * q.limit;
  const [customers, total] = await Promise.all([
    Customer.find(filter).sort({ createdAt: -1 }).skip(skip).limit(q.limit).lean(),
    Customer.countDocuments(filter),
  ]);
  return { customers: await attachUsers(customers, ['createdBy']), total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
};

export const getById = async (id: string) => {
  assertId(id);
  await assertCustomerAccess(id);
  const customer = await tenantModels().Customer.findById(id).lean();
  if (!customer) throw ApiError.notFound('Customer not found');
  return (await attachUsers([customer], ['createdBy']))[0];
};

/** Fields an agent may change on a customer they don't own (contact and profile, not the name). */
const AGENT_NOT_OWNER_LOCKED = ['name', 'status'];

export const update = async (id: string, input: UpdateCustomerInput, actorId?: Types.ObjectId) => {
  assertId(id);
  await assertCustomerAccess(id);
  const { Customer } = tenantModels();
  const current = await Customer.findById(id).select('phone ownerAgentId name status').lean();
  if (!current) throw ApiError.notFound('Customer not found');
  if (currentAgentId() && !ownsCustomer(current)) {
    const locked = AGENT_NOT_OWNER_LOCKED.filter((k) => (input as Record<string, unknown>)[k] !== undefined && (input as Record<string, unknown>)[k] !== (current as unknown as Record<string, unknown>)[k]);
    if (locked.length) throw ApiError.forbidden("This customer belongs to your company; you can update contact details but not the name. Ask your company to change it.", 'CUSTOMER_FIELD_LOCKED');
  }
  const { email: _email, agentId, aadhaar, ...rest } = input;
  const update: Record<string, unknown> = { ...rest, ...aadhaarFields(aadhaar) };
  const chosen = await chosenOwner(agentId);
  if (chosen !== undefined) update.ownerAgentId = chosen;
  const unset: Record<string, ''> = {};
  if (input.email === '') unset.email = '';
  if (input.email) {
    update.email = input.email.toLowerCase();
    if (await Customer.exists({ email: update.email as string, _id: { $ne: new Types.ObjectId(id) } })) {
      throw ApiError.conflict('Another customer already exists with this email.');
    }
  }
  if (input.dateOfBirth) update.dateOfBirth = new Date(input.dateOfBirth);
  if (input.pan && (await Customer.exists({ pan: input.pan, _id: { $ne: new Types.ObjectId(id) } }))) throw ApiError.conflict('Another customer already has this PAN.', 'DUPLICATE_PAN');
  if (input.phone !== undefined) {
    // A masked number (e.g. from a policy PDF) never replaces a full one already on record.
    const incoming = parseMobile(input.phone);
    const existing = parseMobile(current.phone);
    if (incoming?.masked && existing && !existing.masked) delete update.phone;
    else Object.assign(update, mobileKeys(input.phone));
  }

  const updated = await Customer.findByIdAndUpdate(id, { $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { returnDocument: 'after', runValidators: true }).lean();
  if (!updated) throw ApiError.notFound('Customer not found');
  if (actorId) await audit(actorId, 'updated', updated._id, { fields: Object.keys(input) });
  return (await attachUsers([updated], ['createdBy']))[0];
};

export const remove = async (id: string): Promise<void> => {
  assertId(id);
  await assertCustomerAccess(id);
  const { Customer, Policy } = tenantModels();
  if (await Policy.exists({ customerId: new Types.ObjectId(id) })) {
    throw ApiError.conflict('This customer has policies, so the record is kept.', 'CUSTOMER_HAS_POLICIES');
  }
  const deleted = await Customer.findByIdAndDelete(id);
  if (!deleted) throw ApiError.notFound('Customer not found');
  await TenantService.releaseQuota(deleted.tenantId, 'customers');
  // Insuraa Customer app: the record is gone, so its app link and pending invitations stop working.
  await CustomerLinkService.revokeForCustomer(deleted.tenantId, deleted._id, 'CUSTOMER_DELETED', { kind: 'system' });
  await CustomerInvitationService.revokePendingFor({ tenantId: deleted.tenantId, customerId: deleted._id });
  // Their document vault: soft-deleted (files purged after the retention period), every share revoked.
  const { VaultDocument, DocumentGrant, CustomerNote, CustomerFile, FollowUp } = tenantModels();
  const now = new Date();
  await FollowUp.deleteMany({ customerId: deleted._id });
  // Notes and agency files: hidden at once; the files are purged after the same retention period.
  await CustomerNote.updateMany({ customerId: deleted._id, deletedAt: null }, { $set: { deletedAt: now } });
  await CustomerFile.updateMany({ customerId: deleted._id, deletedAt: null }, { $set: { deletedAt: now, purgeAfter: new Date(now.getTime() + env.VAULT_DELETE_RETENTION_DAYS * 86_400_000) } });
  await VaultDocument.updateMany({ ownerCustomerId: deleted._id, status: 'active' }, { $set: { status: 'deleted', deletedAt: now, purgeAfter: new Date(now.getTime() + env.VAULT_DELETE_RETENTION_DAYS * 86_400_000) } });
  await DocumentGrant.updateMany({ ownerCustomerId: deleted._id, status: 'active' }, { $set: { status: 'revoked', revokedAt: now, revokedBy: { kind: 'system', name: 'Customer deleted' } } });
};

/** Possible duplicates of an existing customer, or of details being entered (before saving). */
export const duplicatesOf = async (id: string) => {
  assertId(id);
  await assertCustomerAccess(id);
  const c = await tenantModels().Customer.findById(id).select('name phone email dateOfBirth').lean();
  if (!c) throw ApiError.notFound('Customer not found');
  return findDuplicates(c, c._id);
};
export const checkDuplicates = (input: { name?: string; phone?: string; email?: string; dateOfBirth?: string }) => findDuplicates(input);

/**
 * Merges customer `id` into `intoId` (confirmed by the user): policies, claims, family memberships,
 * portal links and an Insuraa Customer app link move to the kept customer (refused when BOTH have an
 * app link: BOTH_HAVE_APP_ACCESS); empty details of the kept customer are filled from
 * the merged one; the merged customer is deleted (its customer slot is given back).
 */
export const merge = async (id: string, intoId: string, actorId: Types.ObjectId) => {
  assertId(id);
  assertId(intoId);
  if (id === intoId) throw ApiError.badRequest('Choose two different customers.');
  const { Customer, Policy, Claim, FamilyGroup, PortalLink, CustomerNote, CustomerFile, FollowUp } = tenantModels();
  const [from, into] = await Promise.all([Customer.findById(id), Customer.findById(intoId)]);
  if (!from || !into) throw ApiError.notFound('Customer not found');
  const tenantId = getTenantId()!;
  const fromId = from._id;
  // Insuraa Customer app (roadmap Q6): never merge two app accounts (or their vaults) implicitly.
  const [fromLink, intoLink] = await Promise.all([CustomerLinkService.activeFor(tenantId, fromId), CustomerLinkService.activeFor(tenantId, into._id)]);
  if (fromLink && intoLink) {
    throw ApiError.conflict('Both customers use the Insuraa Customer app. Revoke the app access of one of them before merging.', 'BOTH_HAVE_APP_ACCESS');
  }
  // Policies and claims keep their customer as immutable on the model (Mongoose would silently skip
  // it); a confirmed merge is the one deliberate exception, written directly and recorded.
  const policies = await Policy.collection.updateMany(
    { tenantId, customerId: fromId },
    { $set: { customerId: into._id }, $push: { history: { at: new Date(), by: actorId, action: 'customer_merged', from: fromId.toString(), to: into._id.toString() } } } as never
  );
  const claims = await Claim.collection.updateMany({ tenantId, customerId: fromId }, { $set: { customerId: into._id } });
  // Family memberships: re-point, or drop the merged one where the kept customer is already a member.
  const groups = await FamilyGroup.find({ 'members.customerId': fromId });
  for (const g of groups) {
    const hasInto = g.members.some((m) => m.customerId?.equals(into._id));
    g.members = g.members.filter((m) => !(hasInto && m.customerId?.equals(fromId))) as typeof g.members;
    for (const m of g.members) if (m.customerId?.equals(fromId)) m.customerId = into._id;
    await g.save();
  }
  await PortalLink.updateMany({ customerId: fromId }, { $set: { customerId: into._id } });
  // Notes and agency files go with the person (a file keeps its place in the store: storageKey).
  await FollowUp.updateMany({ customerId: fromId }, { $set: { customerId: into._id } }, { timestamps: false });
  await CustomerNote.updateMany({ customerId: fromId }, { $set: { customerId: into._id } }, { timestamps: false });
  await CustomerFile.updateMany({ customerId: fromId }, { $set: { customerId: into._id } }, { timestamps: false });
  for (const k of ['email', 'dateOfBirth', 'gender', 'notes'] as const) if (!into.get(k) && from.get(k)) into.set(k, from.get(k));
  if (!into.address?.street && from.address?.street) into.address = from.address;
  if ((parseMobile(into.phone)?.digits ?? null) === null && parseMobile(from.phone)?.digits) into.phone = from.phone;
  if (!into.ownerAgentId && from.ownerAgentId) into.ownerAgentId = from.ownerAgentId;
  const email = from.email;
  await Customer.deleteOne({ _id: fromId });
  if (email && !into.email) into.email = email;
  await into.save();
  await TenantService.releaseQuota(tenantId, 'customers');
  // The merged-away record's app link (if any) moves to the kept record: same person, same account.
  if (fromLink) await CustomerLinkService.moveOnMerge(fromLink, into._id, actorId);
  await CustomerInvitationService.revokePendingFor({ tenantId, customerId: fromId }, actorId);
  await audit(actorId, 'merged', into._id, { mergedId: fromId.toString(), mergedName: from.name, policies: policies.modifiedCount, claims: claims.modifiedCount, families: groups.length });
  return { kept: (await attachUsers([into.toJSON() as ICustomer], ['createdBy']))[0], moved: { policies: policies.modifiedCount, claims: claims.modifiedCount, families: groups.length } };
};
