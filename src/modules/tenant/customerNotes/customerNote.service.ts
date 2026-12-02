/**
 * Customer notes for the current tenant.
 *
 * - Who may see a note: customers/customerRecords.ts. Adding needs customers.update (routes).
 * - People change only their own notes; owners and admins may delete anyone's (never rewrite them).
 * - An edit keeps the previous text (revisions); deleting hides the note but keeps the record.
 * - A follow-up date schedules a real follow-up, about the note's policy or else the customer (needs
 *   followups.manage; without it a date on a general note is a reminder on the customer).
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext, getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { hasRoleAtLeast, TenantRoleType } from '../../platform/memberships/roles.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import * as FollowUpService from '../followups/followUp.service.js';
import { IFollowUp } from '../followups/followUp.model.js';
import { accessibleCustomer, customerPolicy, recordScope } from '../customers/customerRecords.js';
import { ICustomerNote, NoteType } from './customerNote.model.js';
import { CreateNoteInput, UpdateNoteInput } from './customerNote.validation.js';

export interface NoteActor {
  userId: Types.ObjectId;
  role: TenantRoleType;
}

const audit = (actor: NoteActor, action: string, customerId: Types.ObjectId, noteId: Types.ObjectId) =>
  AuditService.record({ actor: { kind: 'user', id: actor.userId.toString() }, action: `tenant.customer.note_${action}`, resourceType: 'Customer', resourceId: customerId.toString(), metadata: { tenantId: getTenantId()?.toString(), noteId: noteId.toString() } });

const FOLLOW_UP_TYPE: Partial<Record<NoteType, IFollowUp['type']>> = { 'Renewal Discussion': 'Renewal', 'Payment Discussion': 'Payment', 'Phone Call': 'Customer Call', WhatsApp: 'Customer Call', Conversation: 'Customer Call' };

/** The files must be this customer's own and visible to the member. */
const checkFiles = async (customerId: Types.ObjectId, ids: string[] | undefined) => {
  if (!ids?.length) return [];
  const unique = [...new Set(ids)].map((i) => new Types.ObjectId(i));
  const found = await tenantModels().CustomerFile.countDocuments({ _id: { $in: unique }, deletedAt: null, ...(await recordScope([customerId])) });
  if (found !== unique.length) throw ApiError.badRequest('An attachment was not found for this customer.', 'ATTACHMENT_NOT_FOUND');
  return unique;
};

/** Notes as the app shows them: author, policy number and the attachments the member may open. */
export const presentNotes = async (rows: ICustomerNote[]) => {
  const { Policy, CustomerFile } = tenantModels();
  const customerIds = [...new Set(rows.map((r) => r.customerId.toString()))].map((i) => new Types.ObjectId(i));
  const [policies, files, withUsers] = await Promise.all([
    Policy.find({ _id: { $in: rows.map((r) => r.policyId).filter((p): p is Types.ObjectId => !!p) } }).select('policyNumber').lean(),
    CustomerFile.find({ _id: { $in: rows.flatMap((r) => r.attachmentIds ?? []) }, deletedAt: null, ...(await recordScope(customerIds)) }).select('name mimeType sizeBytes').lean(),
    attachUsers(rows.map((r) => ({ ...r })), ['createdBy']),
  ]);
  const number = new Map(policies.map((p) => [p._id.toString(), p.policyNumber]));
  const me = getContext()?.userId?.toString();
  const now = Date.now();
  return withUsers.map((n, i) => ({
    _id: n._id.toString(),
    type: n.type,
    content: n.content,
    policy: n.policyId && number.has(n.policyId.toString()) ? { _id: n.policyId.toString(), policyNumber: number.get(n.policyId.toString())! } : null,
    followUpAt: n.followUpAt ?? null,
    /** A date without a policy: a reminder on the customer. */
    reminder: n.followUpAt && !n.followUpId ? (n.reminderDoneAt ? 'done' : n.followUpAt.getTime() < now ? 'overdue' : 'open') : null,
    attachments: (n.attachmentIds ?? []).flatMap((id) => files.filter((f) => f._id.equals(id)).map((f) => ({ _id: f._id.toString(), name: f.name, mimeType: f.mimeType, sizeBytes: f.sizeBytes }))),
    createdBy: n.createdBy as unknown as { _id: Types.ObjectId; name: string } | null,
    mine: rows[i].createdBy.toString() === me,
    createdAt: n.createdAt,
    editedAt: n.editedAt ?? null,
  }));
};

const load = async (customerId: string, noteId: string) => {
  const customer = await accessibleCustomer(customerId);
  const note = await tenantModels().CustomerNote.findOne({ _id: new Types.ObjectId(noteId), deletedAt: null, ...(await recordScope([customer._id])) });
  if (!note) throw ApiError.notFound('Note not found');
  return note;
};

const one = async (note: { toObject(): unknown }) => (await presentNotes([note.toObject() as ICustomerNote]))[0];

export const create = async (customerId: string, input: CreateNoteInput, actor: NoteActor) => {
  const customer = await accessibleCustomer(customerId);
  const policy = await customerPolicy(customer._id, input.policyId);
  const attachmentIds = await checkFiles(customer._id, input.attachmentIds);
  let followUpAt: Date | null = null;
  let followUpId: Types.ObjectId | null = null;
  if (input.followUpDate) {
    const time = input.followUpTime ?? '10:00';
    followUpAt = FollowUpService.indiaTime(input.followUpDate, time);
    FollowUpService.assertFuture(followUpAt);
    const mayFollowUp = getContext()?.permissions?.includes('followups.manage');
    if (policy && !mayFollowUp) throw ApiError.forbidden("You don't have permission to schedule follow-ups.", 'PERMISSION_REQUIRED');
    // Without that permission, a date on a general note stays a reminder on the customer.
    if (mayFollowUp) {
      const f = await FollowUpService.create({ ...(policy ? { policyId: policy._id.toString() } : { customerId: customer._id.toString() }), date: input.followUpDate, time, type: FOLLOW_UP_TYPE[input.type] ?? 'General', notes: input.content.slice(0, 1000) }, actor.userId);
      followUpId = f._id;
    }
  }
  const { CustomerNote, FollowUp } = tenantModels();
  try {
    const note = await CustomerNote.create({ customerId: customer._id, policyId: policy?._id ?? null, type: input.type, content: input.content, followUpAt, followUpId, attachmentIds, createdBy: actor.userId, updatedBy: actor.userId });
    return await one(note);
  } catch (error) {
    // Never leave a follow-up behind for a note that was not saved.
    if (followUpId && !(await CustomerNote.exists({ followUpId }))) await FollowUp.deleteOne({ _id: followUpId });
    throw error;
  }
};

export const update = async (customerId: string, noteId: string, input: UpdateNoteInput, actor: NoteActor) => {
  const note = await load(customerId, noteId);
  if (!note.createdBy.equals(actor.userId)) throw ApiError.forbidden('Only the person who wrote a note can edit it.', 'NOTE_NOT_YOURS');
  if ((input.content !== undefined && input.content !== note.content) || (input.type && input.type !== note.type)) {
    note.revisions.push({ at: new Date(), by: actor.userId, type: note.type, content: note.content });
    if (input.content !== undefined) note.content = input.content;
    if (input.type) note.type = input.type;
    note.editedAt = new Date();
  }
  if (input.attachmentIds) note.attachmentIds = await checkFiles(note.customerId, input.attachmentIds);
  note.updatedBy = actor.userId;
  await note.save();
  await audit(actor, 'edited', note.customerId, note._id);
  return one(note);
};

export const remove = async (customerId: string, noteId: string, actor: NoteActor) => {
  const note = await load(customerId, noteId);
  if (!note.createdBy.equals(actor.userId) && !hasRoleAtLeast(actor.role, 'admin')) throw ApiError.forbidden('Only the person who wrote a note, or an admin, can delete it.', 'NOTE_NOT_YOURS');
  note.set({ deletedAt: new Date(), deletedBy: actor.userId, updatedBy: actor.userId });
  await note.save();
  await audit(actor, 'deleted', note.customerId, note._id);
};

/** Closes the reminder of a note that has a date but no policy. */
export const completeReminder = async (customerId: string, noteId: string, actor: NoteActor) => {
  const note = await load(customerId, noteId);
  if (!note.followUpAt || note.followUpId) throw ApiError.badRequest('This note has no reminder to complete.', 'NO_REMINDER');
  if (!note.reminderDoneAt) {
    note.set({ reminderDoneAt: new Date(), reminderDoneBy: actor.userId, updatedBy: actor.userId });
    await note.save();
  }
  return one(note);
};
