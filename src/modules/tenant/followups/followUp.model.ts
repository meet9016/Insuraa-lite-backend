/**
 * FollowUp schema (tenant business data): a call / visit planned for a policy (renewal, payment,
 * documents, ...). A policy can have many; scheduling a new one never changes an earlier one.
 *
 * dueAt: the date and time it is planned for (entered in India time, stored in UTC).
 * status: Pending -> Completed | Cancelled | Rescheduled. Rescheduling closes this one as
 *   Rescheduled and creates a new Pending follow-up (rescheduledFromId / rescheduledToId link them),
 *   so the history shows every date that was planned. "Overdue" is not stored: a Pending follow-up
 *   past its time is reported as Overdue (followUp.service.ts effectiveStatus).
 * type (Renewal, Payment, ...) and priority help sort the day's work; both are optional.
 * Who may see one follows its policy: agents only the follow-ups of policies assigned to them
 * (or their sub-agents). The responsible agent is always the policy's current agent.
 * Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';
import { historyEntrySchema, HistoryEntry } from '../policies/policy.model.js';

export const FOLLOW_UP_STATUSES = ['Pending', 'Completed', 'Rescheduled', 'Cancelled'] as const;
export type FollowUpStatus = (typeof FOLLOW_UP_STATUSES)[number];
export const FOLLOW_UP_TYPES = ['Renewal', 'Customer Call', 'Payment', 'Documentation', 'Policy Issuance', 'Claim Enquiry', 'General'] as const;
export const FOLLOW_UP_PRIORITIES = ['Low', 'Normal', 'High'] as const;

export interface IFollowUp {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  /** The policy it is about, or (a lead, a general call) the customer: exactly one of the two. */
  policyId?: Types.ObjectId | null;
  customerId?: Types.ObjectId | null;
  dueAt: Date;
  type: (typeof FOLLOW_UP_TYPES)[number];
  priority: (typeof FOLLOW_UP_PRIORITIES)[number];
  notes?: string | null;
  status: FollowUpStatus;
  /** What happened (when completed) or why (when cancelled). */
  outcome?: string | null;
  closedAt?: Date | null;
  closedBy?: Types.ObjectId | null;
  rescheduledFromId?: Types.ObjectId | null;
  rescheduledToId?: Types.ObjectId | null;
  createdBy: Types.ObjectId;
  updatedBy: Types.ObjectId;
  history: HistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

export const followUpSchema = new Schema<IFollowUp>(
  {
    policyId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    // Changed only by a confirmed customer merge.
    customerId: { type: Schema.Types.ObjectId, default: null },
    dueAt: { type: Date, required: true },
    type: { type: String, enum: FOLLOW_UP_TYPES, default: 'General' },
    priority: { type: String, enum: FOLLOW_UP_PRIORITIES, default: 'Normal' },
    notes: { type: String, trim: true, maxlength: 1000, default: null },
    status: { type: String, enum: FOLLOW_UP_STATUSES, default: 'Pending' },
    outcome: { type: String, trim: true, maxlength: 1000, default: null },
    closedAt: { type: Date, default: null },
    closedBy: { type: Schema.Types.ObjectId, default: null },
    rescheduledFromId: { type: Schema.Types.ObjectId, default: null },
    rescheduledToId: { type: Schema.Types.ObjectId, default: null },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
    history: { type: [historyEntrySchema], default: [] },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

followUpSchema.plugin(tenantScopePlugin);
followUpSchema.pre('validate', function () {
  if (!this.policyId === !this.customerId) throw new Error('A follow-up is about a policy or a customer.');
});
followUpSchema.index({ tenantId: 1, customerId: 1, dueAt: -1 }, { partialFilterExpression: { customerId: { $type: 'objectId' } } });
// Today / pending / overdue lists and the calendar.
followUpSchema.index({ tenantId: 1, status: 1, dueAt: 1 });
// A policy's follow-up history.
followUpSchema.index({ tenantId: 1, policyId: 1, dueAt: -1 });
