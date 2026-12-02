/**
 * CustomerNote schema (tenant business data): something that happened with a customer (a call, a
 * meeting, a WhatsApp chat, a remark), shown on the customer's and the policy's activity timeline.
 *
 * policyId       the policy it is about (optional; always one of this customer's).
 * followUpAt     when to come back to the customer. Normally a real follow-up is created (followUpId);
 *                a date without one is a reminder on the customer, closed with reminderDoneAt.
 * attachmentIds  files of this customer (customerFiles).
 * revisions      what the note said before each edit, by whom and when. Deleting keeps the record
 *                (deletedAt): it disappears from every list but stays for the audit.
 * Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export const NOTE_TYPES = ['Conversation', 'Phone Call', 'WhatsApp', 'Email', 'Meeting', 'Renewal Discussion', 'Payment Discussion', 'Service Request', 'Follow-up', 'General'] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

export interface NoteRevision {
  at: Date;
  by: Types.ObjectId;
  type: NoteType;
  content: string;
}

export interface ICustomerNote {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  customerId: Types.ObjectId;
  policyId?: Types.ObjectId | null;
  type: NoteType;
  content: string;
  followUpAt?: Date | null;
  followUpId?: Types.ObjectId | null;
  reminderDoneAt?: Date | null;
  reminderDoneBy?: Types.ObjectId | null;
  attachmentIds: Types.ObjectId[];
  createdBy: Types.ObjectId;
  updatedBy: Types.ObjectId;
  editedAt?: Date | null;
  revisions: NoteRevision[];
  deletedAt?: Date | null;
  deletedBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const revisionSchema = new Schema<NoteRevision>(
  { at: { type: Date, required: true }, by: { type: Schema.Types.ObjectId, required: true }, type: { type: String, required: true }, content: { type: String, required: true } },
  { _id: false }
);

export const customerNoteSchema = new Schema<ICustomerNote>(
  {
    // Changed only by a confirmed customer merge.
    customerId: { type: Schema.Types.ObjectId, required: true },
    policyId: { type: Schema.Types.ObjectId, default: null },
    type: { type: String, enum: NOTE_TYPES, default: 'General' },
    content: { type: String, required: true, trim: true, maxlength: 4000 },
    followUpAt: { type: Date, default: null },
    followUpId: { type: Schema.Types.ObjectId, default: null },
    reminderDoneAt: { type: Date, default: null },
    reminderDoneBy: { type: Schema.Types.ObjectId, default: null },
    attachmentIds: { type: [Schema.Types.ObjectId], default: [] },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
    editedAt: { type: Date, default: null },
    revisions: { type: [revisionSchema], default: [] },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

customerNoteSchema.plugin(tenantScopePlugin);
customerNoteSchema.index({ tenantId: 1, customerId: 1, createdAt: -1 });
customerNoteSchema.index({ tenantId: 1, policyId: 1, createdAt: -1 });
