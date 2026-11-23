/**
 * Zod schemas for commissions. Percentages are sent as numbers (e.g. 12.5, at most 2 decimals) and
 * stored as basis points; amounts are whole paise. premiumPaise may be left out: the policy's
 * premium for the chosen basis is used (Net = net premium, Gross = total premium, OD = OD premium).
 * Also: the agent's share, payments, allocations, adjustments and holds. Every request that moves
 * money carries an idempotency key, so repeating it changes nothing.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { POLICY_TYPES } from '../policies/policy.model.js';
import { notFutureDate } from '../../../core/validation/fields.js';
import { AGENT_SHARE_TYPES, CALCULATION_METHODS, COMMISSION_STATUSES, PREMIUM_BASES } from './commission.model.js';
import { AGENCY_SETTLEMENTS, AGENT_SETTLEMENTS } from './commission.ledger.js';
import { PAYMENT_DIRECTIONS, PAYMENT_MODES } from './commissionPayment.model.js';

const paise = z.number().int().min(0).max(1e13);
const percent = z
  .number()
  .min(0, 'From 0 to 100')
  .max(100, 'From 0 to 100')
  .refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, 'At most 2 decimals');
const date = z.string().date('Use YYYY-MM-DD');

/** The agent's share of the commission. None: the agency keeps it all (the agent is credited for the sale only). */
export const agentShareSchema = z
  .object({
    type: z.enum(['None', ...AGENT_SHARE_TYPES]),
    percent: percent.optional(),
    fixedPaise: paise.optional(),
    tdsPercent: percent.default(0),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.type === 'Percentage' && v.percent === undefined) ctx.addIssue({ code: 'custom', path: ['percent'], message: 'Enter the agent’s share.' });
    if ((v.type === 'Fixed' || v.type === 'Manual') && v.fixedPaise === undefined) ctx.addIssue({ code: 'custom', path: ['fixedPaise'], message: 'Enter the agent’s amount.' });
  });

const values = {
  premiumBasis: z.enum(PREMIUM_BASES),
  premiumPaise: paise.optional(),
  calculation: z.enum(CALCULATION_METHODS),
  ratePercent: percent.optional(),
  fixedPaise: paise.optional(),
  tdsPercent: percent.default(0),
  notes: z.string().trim().max(1000).optional(),
  agentShare: agentShareSchema.optional(),
};

const methodCheck = (v: { calculation?: string; ratePercent?: number; fixedPaise?: number }, ctx: z.RefinementCtx) => {
  if (v.calculation === 'Percentage' && v.ratePercent === undefined) ctx.addIssue({ code: 'custom', path: ['ratePercent'], message: 'Enter the commission percentage.' });
  if (v.calculation && v.calculation !== 'Percentage' && v.fixedPaise === undefined) ctx.addIssue({ code: 'custom', path: ['fixedPaise'], message: 'Enter the commission amount.' });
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
    agentShare: values.agentShare,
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
  customer: z.string().trim().max(100).optional(),
  settlement: z.enum(AGENCY_SETTLEMENTS).optional(),
  agentSettlement: z.enum(AGENT_SETTLEMENTS).optional(),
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
export const commissionFiltersSchema = z.object(filters);
export const COMMISSION_REPORTS = ['policies', 'by-agent', 'agency-received', 'agency-outstanding', 'agent-payable', 'agent-paid', 'agent-outstanding', 'payments', 'receipts', 'payouts', 'allocations'] as const;
export const PAYMENT_STATUSES = ['Unallocated', 'Partially Allocated', 'Fully Allocated', 'Reversed'] as const;
export const exportCommissionsQuerySchema = z.object({
  ...filters,
  report: z.enum(COMMISSION_REPORTS).optional(),
  sortBy: z.enum(COMMISSION_SORT_FIELDS).optional(),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
  direction: z.enum(PAYMENT_DIRECTIONS).optional(),
  paymentSearch: z.string().trim().max(100).optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
});

const idempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/, 'Invalid request key');
const allocationItem = z.object({ commissionId: objectId, amountPaise: paise.min(1, 'Enter an amount'), notes: z.string().trim().max(500).optional() }).strict();
const allocations = z.array(allocationItem).max(200);

export const createPaymentSchema = z
  .object({
    direction: z.enum(PAYMENT_DIRECTIONS),
    insuranceCompanyId: objectId.optional(),
    agentId: objectId.optional(),
    amountPaise: paise.min(1, 'Enter the amount'),
    paymentDate: notFutureDate,
    mode: z.enum(PAYMENT_MODES),
    transactionRef: z.string().trim().max(120).optional(),
    bankRef: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(1000).optional(),
    allocations: allocations.optional(),
    idempotencyKey,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.direction === 'incoming' && !v.insuranceCompanyId) ctx.addIssue({ code: 'custom', path: ['insuranceCompanyId'], message: 'Choose the insurance company.' });
    if (v.direction === 'outgoing' && !v.agentId) ctx.addIssue({ code: 'custom', path: ['agentId'], message: 'Choose the agent.' });
    if (v.direction === 'incoming' && v.agentId) ctx.addIssue({ code: 'custom', path: ['agentId'], message: 'A receipt comes from an insurer.' });
    if (v.direction === 'outgoing' && v.insuranceCompanyId) ctx.addIssue({ code: 'custom', path: ['insuranceCompanyId'], message: 'A payout goes to an agent.' });
  });
export const allocateSchema = z.object({ allocations: allocations.min(1, 'Choose at least one policy'), idempotencyKey }).strict();
export const reverseSchema = z.object({ reason: z.string().trim().min(3, 'Explain the correction').max(500) }).strict();
export const adjustCommissionSchema = z
  .object({
    agencyAdjustmentPaise: z.number().int().min(-1e13).max(1e13).optional(),
    agentAdjustmentPaise: z.number().int().min(-1e13).max(1e13).optional(),
    reason: z.string().trim().min(3, 'Explain the adjustment').max(500),
    idempotencyKey,
  })
  .strict();
export const holdSchema = z.object({ onHold: z.boolean(), reason: z.string().trim().max(500).optional() }).strict();
export const eligibleQuerySchema = z.object({ direction: z.enum(PAYMENT_DIRECTIONS), insuranceCompanyId: objectId.optional(), agentId: objectId.optional(), search: z.string().trim().max(100).optional() });
const paymentFilters = {
  direction: z.enum(PAYMENT_DIRECTIONS).optional(),
  insuranceCompanyId: objectId.optional(),
  agentId: objectId.optional(),
  from: date.optional(),
  to: date.optional(),
  search: z.string().trim().max(100).optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
};
export const listPaymentsQuerySchema = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20), ...paymentFilters });
const paymentFiltersSchema = z.object(paymentFilters);

export type CreateCommissionInput = z.infer<typeof createCommissionSchema>;
export type UpdateCommissionInput = z.infer<typeof updateCommissionSchema>;
export type CommissionStatusInput = z.infer<typeof commissionStatusSchema>;
export type ListCommissionsQuery = z.infer<typeof listCommissionsQuerySchema>;
export type CommissionFilters = z.infer<typeof commissionFiltersSchema>;
export type CommissionExportQuery = z.infer<typeof exportCommissionsQuerySchema>;
export type AgentShareInput = z.infer<typeof agentShareSchema>;
export type CreatePaymentInput = z.infer<typeof createPaymentSchema>;
export type AllocateInput = z.infer<typeof allocateSchema>;
export type AdjustCommissionInput = z.infer<typeof adjustCommissionSchema>;
export type HoldInput = z.infer<typeof holdSchema>;
export type EligibleQuery = z.infer<typeof eligibleQuerySchema>;
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;
export type PaymentFilters = z.infer<typeof paymentFiltersSchema>;
