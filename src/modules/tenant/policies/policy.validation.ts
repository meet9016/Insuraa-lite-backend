/**
 * Zod schemas for policies: create, update, status change and list query.
 * Amounts are whole paise. tenantId, status history and creator fields can't be sent by clients.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { POLICY_STATUSES, POLICY_TYPES, PREMIUM_FREQUENCIES } from './policy.model.js';

const paise = z.number().int().min(0).max(1e13);
const date = z.string().date('Use YYYY-MM-DD');

const fields = {
  type: z.enum(POLICY_TYPES),
  insurer: z.string().trim().min(2).max(120),
  planName: z.string().trim().max(120).optional(),
  sumInsuredPaise: paise,
  premiumPaise: paise,
  premiumFrequency: z.enum(PREMIUM_FREQUENCIES).default('Yearly'),
  startDate: date,
  endDate: date,
  notes: z.string().trim().max(2000).optional(),
};

export const createPolicySchema = z
  .object({
    policyNumber: z.string().trim().min(3).max(50).regex(/^[A-Za-z0-9/_-]+$/, 'Use letters, digits, / _ or -'),
    customerId: objectId,
    ...fields,
    /** Ask for the policy to start Active (checked on the server); otherwise it is a Draft. */
    activate: z.boolean().default(false),
  })
  .strict();

export const updatePolicySchema = z
  .object({
    type: fields.type.optional(),
    insurer: fields.insurer.optional(),
    planName: fields.planName,
    sumInsuredPaise: paise.optional(),
    premiumPaise: paise.optional(),
    premiumFrequency: z.enum(PREMIUM_FREQUENCIES).optional(),
    startDate: date.optional(),
    endDate: date.optional(),
    notes: fields.notes,
  })
  .strict();

export const policyStatusSchema = z.object({ status: z.enum(POLICY_STATUSES) }).strict();

export const listPoliciesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().max(100).optional(),
  status: z.enum(POLICY_STATUSES).optional(),
  type: z.enum(POLICY_TYPES).optional(),
  customerId: objectId.optional(),
});

export type CreatePolicyInput = z.infer<typeof createPolicySchema>;
export type UpdatePolicyInput = z.infer<typeof updatePolicySchema>;
export type ListPoliciesQuery = z.infer<typeof listPoliciesQuerySchema>;
