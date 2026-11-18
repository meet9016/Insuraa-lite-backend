/**
 * ClientNote model (platform collection `clientnotes`): one recorded interaction between Insuraa
 * (a super admin or a staff member) and a client company, with an optional follow-up.
 *
 * Notes are history: the text, type, time and author never change after they are written, and
 * notes are never deleted through the API. Only the follow-up moves (PENDING -> COMPLETED /
 * CANCELLED, or a new due time while PENDING); who closed it and when is kept on it.
 * `followUp.assigneeId` is the staff member responsible for the follow-up: the client's assigned
 * staff when it was scheduled, moved along when the client is reassigned (StaffService.assign).
 * The client's summaries (tenant.crm.lastInteractionAt / nextFollowUpAt) are kept in step by
 * crm.service.ts. Platform data: always filtered by tenantId explicitly.
 */
import { Schema, model, Types, Model } from 'mongoose';

export const INTERACTION_TYPES = ['CALL', 'WHATSAPP', 'EMAIL', 'MEETING', 'OTHER'] as const;
export type InteractionType = (typeof INTERACTION_TYPES)[number];

export const FOLLOW_UP_STATUSES = ['PENDING', 'COMPLETED', 'CANCELLED'] as const;
export type FollowUpStatus = (typeof FOLLOW_UP_STATUSES)[number];

export interface ClientFollowUp {
  dueAt: Date;
  status: FollowUpStatus;
  /** Why the follow-up is needed (optional; the note text explains the context). */
  reason?: string | null;
  assigneeId?: Types.ObjectId | null;
  closedAt?: Date | null;
  closedBy?: Types.ObjectId | null;
  /** The note recorded when the follow-up was completed (the outcome of the call), if any. */
  outcomeNoteId?: Types.ObjectId | null;
}

export interface IClientNote {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  body: string;
  interactionType: InteractionType;
  /** When the interaction happened (UTC). */
  interactedAt: Date;
  authorId: Types.ObjectId;
  /** The author's name when the note was written (kept even if the account changes later). */
  authorName: string;
  /** The follow-up this note completed, when it was written as a follow-up's outcome. */
  completesFollowUpOf?: Types.ObjectId | null;
  followUp?: ClientFollowUp | null;
  createdAt: Date;
  updatedAt: Date;
}

const clientNoteSchema = new Schema<IClientNote>(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
    body: { type: String, required: true, trim: true, minlength: 1, maxlength: 2000 },
    interactionType: { type: String, enum: INTERACTION_TYPES, required: true },
    interactedAt: { type: Date, required: true },
    authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    authorName: { type: String, required: true, trim: true, maxlength: 100 },
    completesFollowUpOf: { type: Schema.Types.ObjectId, ref: 'ClientNote', default: null },
    followUp: {
      type: {
        dueAt: { type: Date, required: true },
        status: { type: String, enum: FOLLOW_UP_STATUSES, required: true, default: 'PENDING' },
        reason: { type: String, trim: true, maxlength: 300, default: null },
        assigneeId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        closedAt: { type: Date, default: null },
        closedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        outcomeNoteId: { type: Schema.Types.ObjectId, ref: 'ClientNote', default: null },
        _id: false,
      },
      default: null,
    },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

// A client's timeline, newest first.
clientNoteSchema.index({ tenantId: 1, interactedAt: -1, _id: -1 });
// Follow-up lists and counts: everyone's (Super Admin) and one staff member's.
clientNoteSchema.index({ 'followUp.status': 1, 'followUp.dueAt': 1 }, { partialFilterExpression: { followUp: { $type: 'object' } } });
clientNoteSchema.index({ 'followUp.assigneeId': 1, 'followUp.status': 1, 'followUp.dueAt': 1 }, { partialFilterExpression: { followUp: { $type: 'object' } } });
// The client's next pending follow-up.
clientNoteSchema.index({ tenantId: 1, 'followUp.status': 1, 'followUp.dueAt': 1 }, { partialFilterExpression: { followUp: { $type: 'object' } } });
// Staff performance: interactions recorded by one person in a period.
clientNoteSchema.index({ authorId: 1, interactedAt: -1 });

export const ClientNote: Model<IClientNote> = model<IClientNote>('ClientNote', clientNoteSchema);
