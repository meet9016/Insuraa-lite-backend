/**
 * Zod schemas for the premium calendar. fy: an Indian financial year, "2026-27".
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { RENEWAL_STAGES } from './renewal.model.js';

const monthText = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const day = z.string().date('Use YYYY-MM-DD');

const filterFields = {
  fy: z.string().regex(/^\d{4}-\d{2}$/, 'Use e.g. 2026-27'),
  search: z.string().trim().max(100).optional(),
  kind: z.enum(['renewal', 'premium', 'maturity', 'all']).default('renewal'),
  /** Open: everything not yet renewed or lost. */
  stage: z.enum([...RENEWAL_STAGES, 'Upcoming', 'Expired', 'Open']).optional(),
  agentId: z.union([objectId, z.literal('none')]).optional(),
  insuranceType: z.string().trim().max(40).optional(),
  insurer: z.string().trim().max(120).optional(),
  groupCode: z.string().trim().max(20).optional(),
};
const sort = { sortBy: z.enum(['date', 'customer', 'insurer', 'premium', 'estimated', 'stage']).optional(), sortDir: z.enum(['asc', 'desc']).default('asc') };

export const renewalFiltersSchema = z.object(filterFields);
export const renewalMonthSchema = z.object({ ...filterFields, month: monthText });
export const renewalListSchema = z.object({
  ...filterFields,
  ...sort,
  month: monthText.optional(),
  day: day.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const setStageSchema = z
  .object({
    /** The end date of the renewal being worked on (YYYY-MM-DD). */
    cycleEnd: day,
    stage: z.enum(RENEWAL_STAGES),
    renewalPremiumPaise: z.number().int().min(0).max(1e13).nullable().optional(),
    remark: z.string().trim().max(1000).optional(),
    lostReason: z.string().trim().max(300).optional(),
    renewedPolicyId: objectId.nullable().optional(),
    followUpDate: day.optional(),
    followUpTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24-hour)').optional(),
  })
  .strict();

const items = z.array(z.object({ policyId: objectId, cycleEnd: day }).strict()).min(1).max(100);
export const bulkStageSchema = z.object({ items, stage: z.enum(RENEWAL_STAGES), remark: z.string().trim().max(1000).optional(), lostReason: z.string().trim().max(300).optional() }).strict();
export const bulkAgentSchema = z.object({ policyIds: z.array(objectId).min(1).max(100), agentId: objectId.nullable() }).strict();
export const reminderSchema = z.object({ items, channel: z.enum(['email', 'whatsapp']), language: z.enum(['en', 'hi', 'gu']).default('en') }).strict();
export type BulkStageInput = z.infer<typeof bulkStageSchema>;
export type ReminderInput = z.infer<typeof reminderSchema>;

export type RenewalFilters = z.infer<typeof renewalFiltersSchema>;
export type RenewalListQuery = z.infer<typeof renewalListSchema>;
export type SetStageInput = z.infer<typeof setStageSchema>;
