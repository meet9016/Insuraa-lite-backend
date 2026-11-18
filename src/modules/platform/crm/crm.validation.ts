/**
 * Request schemas for the CRM (/api/v1/platform/crm, super admins and staff) and the client-list
 * filters shared with the Super Admin Clients list (tenant.validation.ts listTenantsQuery).
 */
import { z } from 'zod';
import { objectId, paginationQuery } from '../../../core/validation/common.js';
import { LIFECYCLE_STATES } from '../tenants/tenantLifecycle.js';
import { INTERACTION_TYPES } from './clientNote.model.js';

/** Dates arrive as ISO strings from the browser (converted from the user's local time there). */
const isoDate = z.coerce.date().refine((d) => !Number.isNaN(d.getTime()), 'Invalid date');
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Client list filters and sorts (Super Admin Clients list and the staff's My clients list).
 * account: active = the company may use Insuraa now (trial / paid); inactive = anything else.
 * billing: trial / paid / expired (trial over). activity: by tenant.activity.lastActiveAt.
 * followUp: by the client's next pending follow-up. staffId: 'unassigned' for clients nobody has.
 */
export const clientListFilters = paginationQuery.extend({
  state: z.enum(LIFECYCLE_STATES).optional(),
  staffId: z.union([objectId, z.literal('unassigned')]).optional(),
  account: z.enum(['active', 'inactive']).optional(),
  billing: z.enum(['trial', 'paid', 'expired']).optional(),
  activity: z.enum(['active', 'never', 'inactive_7', 'inactive_15', 'inactive_30']).optional(),
  followUp: z.enum(['due_today', 'overdue', 'scheduled', 'none']).optional(),
  sort: z.enum(['newest', 'oldest', 'recently_active', 'least_active', 'next_follow_up']).default('newest'),
});

/** The interaction itself; the time may not be in the future (beyond a few minutes of clock drift). */
const interaction = {
  body: z.string().trim().min(1, 'Write what was discussed').max(2000),
  interactionType: z.enum(INTERACTION_TYPES),
  interactedAt: isoDate.refine((d) => d.getTime() <= Date.now() + 10 * 60 * 1000, 'The interaction time cannot be in the future').optional(),
};

const followUpInput = z
  .object({
    dueAt: isoDate.refine((d) => d.getTime() < Date.now() + 2 * YEAR_MS, 'Choose a date within two years'),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

export const createNoteSchema = z
  .object({
    ...interaction,
    followUp: followUpInput.optional(),
  })
  .strict();

export const notesQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** today = due later today (business day); overdue = due time passed; upcoming = after today. */
export const followUpsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  view: z.enum(['today', 'overdue', 'upcoming', 'pending', 'completed', 'cancelled']).default('pending'),
  /** Super Admin only (ignored for staff, who always see their own). 'unassigned' = nobody's. */
  staffId: z.union([objectId, z.literal('unassigned')]).optional(),
  tenantId: objectId.optional(),
  /** '1': add the count of every view (board columns / tabs); '0' when only the rows are needed. */
  includeCounts: z.enum(['0', '1']).default('1'),
});

export const followUpCountsQuery = followUpsQuery.pick({ staffId: true, tenantId: true });

/** Complete a follow-up, optionally recording what happened (a new note, which may schedule the next follow-up). */
export const completeFollowUpSchema = z
  .object({
    outcome: z.object({ ...interaction, followUp: followUpInput.optional() }).strict().optional(),
  })
  .strict();

export const cancelFollowUpSchema = z.object({ reason: z.string().trim().max(300).optional() }).strict();

export const rescheduleFollowUpSchema = followUpInput;

export const clientIdParams = z.object({ id: objectId });
export const followUpIdParams = z.object({ id: objectId });

export const overviewQuery = z.object({
  /** The period for "clients contacted" and "follow-ups completed" per staff member. */
  days: z.coerce.number().int().refine((d) => [7, 30, 90].includes(d), 'days must be 7, 30 or 90').default(30),
});

export type ClientListFilters = z.infer<typeof clientListFilters>;
export type CreateNoteBody = z.infer<typeof createNoteSchema>;
export type NotesQuery = z.infer<typeof notesQuery>;
export type FollowUpsQuery = z.infer<typeof followUpsQuery>;
export type FollowUpCountsQuery = z.infer<typeof followUpCountsQuery>;
export type CompleteFollowUpBody = z.infer<typeof completeFollowUpSchema>;
export type RescheduleFollowUpBody = z.infer<typeof rescheduleFollowUpSchema>;
export type OverviewQuery = z.infer<typeof overviewQuery>;
