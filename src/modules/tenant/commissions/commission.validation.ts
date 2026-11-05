/**
 * Zod schemas for commissions. Percentages are sent as numbers (e.g. 12.5, at most 2 decimals) and
 * stored as basis points; amounts are whole paise. premiumPaise may be left out: the policy's
 * premium for the chosen basis is used (Net = net premium, Gross = total premium, OD = OD premium).
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { POLICY_TYPES } from '../policies/policy.model.js';
import { CALCULATION_METHODS, COMMISSION_STATUSES, PREMIUM_BASES } from './commission.model.js';

const paise = z.number().int().min(0).max(1e13);
const percent = z
  .number()
  .min(0, 'From 0 to 100')
  .max(100, 'From 0 to 100')
  .refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, 'At most 2 decimals');
const date = z.string().date('Use YYYY-MM-DD');

const values = {
  premiumBasis: z.enum(PREMIUM_BASES),
  premiumPaise: paise.optional(),
  calculation: z.enum(CALCULATION_METHODS),
  ratePercent: percent.optional(),
  fixedPaise: paise.optional(),
  tdsPercent: percent.default(0),
  notes: z.string().trim().max(1000).optional(),
};

const methodCheck = (v: { calculation?: string; ratePercent?: number; fixedPaise?: number }, ctx: z.RefinementCtx) => {
  if (v.calculation === 'Percentage' && v.ratePercent === undefined) ctx.addIssue({ code: 'custom', path: ['ratePercent'], message: 'Enter the commission percentage.' });
  if (v.calculation === 'Fixed' && v.fixedPaise === undefined) ctx.addIssue({ code: 'custom', path: ['fixedPaise'], message: 'Enter the commission amount.' });
};

export const createCommissionSchema = z.object({ policyId: objectId, ...values }).strict().superRefine(methodCheck);

export const updateCommissionSchema = z
  .object({
    premiumBasis: values.premiumBasis.optional(),
    premiumPaise: values.premiumPaise,
    calculation: values.calculation.optional(),
    ratePercent: values.ratePercent,
    fixedPaise: values.fixedPaise,
    tdsPercent: percent.optional(),
    notes: values.notes,
  })
  .strict();

export const commissionStatusSchema = z
  .object({
    status: z.enum(COMMISSION_STATUSES),
    paymentReference: z.string().trim().max(120).optional(),
    paidOn: date.optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

const filters = {
  status: z.enum(COMMISSION_STATUSES).optional(),
  agentId: objectId.optional(),
  product: z.enum(POLICY_TYPES).optional(),
  insuranceCompanyId: objectId.optional(),
  policyId: objectId.optional(),
  from: date.optional(),
  to: date.optional(),
  search: z.string().trim().max(100).optional(),
};

/** Commission table columns that can be sorted on the server. */
export const COMMISSION_SORT_FIELDS = ['policyNumber', 'premiumPaise', 'commissionPaise', 'tdsPaise', 'payoutPaise', 'status', 'createdAt'] as const;

export const listCommissionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sortBy: z.enum(COMMISSION_SORT_FIELDS).optional(),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
  ...filters,
});
export const exportCommissionsQuerySchema = z.object(filters);

export type CreateCommissionInput = z.infer<typeof createCommissionSchema>;
export type UpdateCommissionInput = z.infer<typeof updateCommissionSchema>;
export type CommissionStatusInput = z.infer<typeof commissionStatusSchema>;
export type ListCommissionsQuery = z.infer<typeof listCommissionsQuerySchema>;
export type CommissionFilters = z.infer<typeof exportCommissionsQuerySchema>;
