/**
 * Zod schemas for follow-ups. date (YYYY-MM-DD) and time (HH:mm, 24-hour) are India time.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { FOLLOW_UP_PRIORITIES, FOLLOW_UP_TYPES } from './followUp.model.js';

const date = z.string().date('Use YYYY-MM-DD');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24-hour)');
const notes = z.string().trim().max(1000);

const type = z.enum(FOLLOW_UP_TYPES);
const priority = z.enum(FOLLOW_UP_PRIORITIES);

export const createFollowUpSchema = z.object({ policyId: objectId.optional(), customerId: objectId.optional(), date, time, type: type.optional(), priority: priority.optional(), notes: notes.optional() }).strict().refine((v) => !!v.policyId !== !!v.customerId, 'Choose the policy or the customer it is about.');
export const rescheduleFollowUpSchema = z.object({ date, time, notes: notes.optional() }).strict();
export const closeFollowUpSchema = z.object({ outcome: notes.optional() }).strict();
/** Notes, type and priority of a pending follow-up (its date is changed by rescheduling). */
export const followUpNotesSchema = z.object({ notes: notes.optional(), type: type.optional(), priority: priority.optional() }).strict();

/**
 * Lists (a pending follow-up is never in two of them):
 *   overdue  pending, its time has passed
 *   today    pending, later today (India time)
 *   pending  pending, from tomorrow on
 *   open     every pending one (overdue + today + pending)
 *   completed, cancelled (cancelled and rescheduled), all
 */
export const FOLLOW_UP_VIEWS = ['today', 'pending', 'overdue', 'open', 'completed', 'cancelled', 'all'] as const;
export const listFollowUpsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  view: z.enum(FOLLOW_UP_VIEWS).default('pending'),
  // Column sort (optional; default: pending views soonest first, history newest first).
  sortBy: z.enum(['dueAt', 'type', 'status']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
  search: z.string().trim().max(100).optional(),
  policyId: objectId.optional(),
  /** Follow-ups about the customer themselves, not about one of their policies. */
  customerId: objectId.optional(),
  type: type.optional(),
  priority: priority.optional(),
  from: date.optional(),
  to: date.optional(),
});
export const calendarQuerySchema = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM') });

export type CreateFollowUpInput = z.infer<typeof createFollowUpSchema>;
export type RescheduleFollowUpInput = z.infer<typeof rescheduleFollowUpSchema>;
export type CloseFollowUpInput = z.infer<typeof closeFollowUpSchema>;
export type ListFollowUpsQuery = z.infer<typeof listFollowUpsQuerySchema>;
