/**
 * Zod schemas for policies: create, update, status change and list query.
 * Amounts are whole paise. tenantId, status history and creator fields can't be sent by clients.
 * FRD 8.2 fields are optional (older forms keep working). `insurer` may be left out when
 * `insuranceCompanyId` is given (the name is then taken from that record). `extractionJobId`: the
 * policy is saved from that AI extraction and its PDF is attached (create only).
 * `newInsuranceCompany` / `newCompanyPlan` (create only): used when no id is given; the existing
 * record with that name is used, or it is added to the company's list.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { notFutureDate } from '../../../core/validation/fields.js';
import { CUSTOMER_PAYMENT_MODES, GENDERS, PLAN_TYPES, POLICY_STATUSES, POLICY_TYPES, PREMIUM_FREQUENCIES } from './policy.model.js';

const paise = z.number().int().min(0).max(1e13);
const date = z.string().date('Use YYYY-MM-DD');
const years = z.number().int().min(1, 'Must be 1–100 years').max(100, 'Must be 1–100 years');
const optional = <T extends z.ZodTypeAny>(s: T) => s.nullable().optional();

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

/** FRD 8.2 form fields (all optional). */
const formFields = {
  insuranceCompanyId: optional(objectId),
  /** Insurance Type Master code (Personal Accident, ...); worked out from type + details when left out. */
  insuranceTypeCode: optional(z.string().trim().regex(/^[A-Za-z0-9_-]{2,40}$/)),
  /** The legal insurer (platform catalogue) confirmed for a new insurance company entry. */
  catalogInsurerId: optional(objectId),
  companyPlanId: optional(objectId),
  planType: optional(z.enum(PLAN_TYPES)),
  policyTermYears: optional(years),
  premiumTermYears: optional(years),
  loginDate: optional(date),
  premiumEndDate: optional(date),
  maturityAmountPaise: optional(paise),
  netPremiumPaise: optional(paise),
  odPremiumPaise: optional(paise),
  tpPremiumPaise: optional(paise),
  addonPremiumPaise: optional(paise),
  gstPaise: optional(paise),
  gstPercent: optional(z.number().min(0).max(100)),
  stampDutyPaise: optional(paise),
  basePremiumPaise: optional(paise),
  customerPaymentPrinted: optional(z.string().trim().max(60)),
  issueDate: optional(date),
  insuredPersons: optional(
    z
      .array(
        z
          .object({
            name: z.string().trim().min(1, 'Enter the name').max(120),
            gender: optional(z.enum(GENDERS)),
            dateOfBirth: optional(notFutureDate),
            age: optional(z.number().int().min(0).max(120)),
            relationship: optional(z.string().trim().max(60)),
          })
          .strict()
      )
      .max(20)
  ),
  addons: optional(z.array(z.object({ name: z.string().trim().min(1).max(120), premiumPaise: optional(paise) }).strict()).max(30)),
  nominee: optional(z.object({ name: optional(z.string().trim().max(120)), relationship: optional(z.string().trim().max(60)), dateOfBirth: optional(notFutureDate) }).strict()),
  intermediary: optional(z.object({ name: optional(z.string().trim().max(120)), code: optional(z.string().trim().max(60)), phone: optional(z.string().trim().max(30)) }).strict()),
  tpaName: optional(z.string().trim().max(120)),
  imdName: optional(z.string().trim().max(120)),
  payInInstalments: z.boolean().optional(),
  referenceBy: optional(z.string().trim().max(120)),
  commissionPercent: optional(z.number().min(0).max(100)),
  customerPaymentMode: optional(z.enum(CUSTOMER_PAYMENT_MODES)),
  details: optional(
    z
      .record(z.string().regex(/^[a-z0-9_]{1,60}$/), z.union([z.string().trim().max(500), z.number()]))
      .refine((d) => Object.keys(d).length <= 60, 'Too many details')
  ),
};

export const createPolicySchema = z
  .object({
    policyNumber: z.string().trim().min(3).max(50).regex(/^[A-Za-z0-9/_-]+$/, 'Use letters, digits, / _ or -'),
    customerId: objectId,
    ...fields,
    insurer: fields.insurer.optional(),
    ...formFields,
    /** An insurance company / plan not in the list yet (e.g. read from the PDF): added on save. */
    newInsuranceCompany: z.string().trim().min(2).max(120).optional(),
    newCompanyPlan: z.string().trim().min(1).max(120).optional(),
    /** Save from this AI extraction (attaches its PDF; one policy per extraction). */
    extractionJobId: objectId.optional(),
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
    ...formFields,
    newInsuranceCompany: z.string().trim().min(2).max(120).optional(),
    newCompanyPlan: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

/** Activate a draft (the only status change a user makes; see POLICY_TRANSITIONS). */
export const policyStatusSchema = z.object({ status: z.literal('Active') }).strict();

/**
 * Policy list / export filters. Date ranges are inclusive days (YYYY-MM-DD, India time).
 * fy: an Indian financial year "2025-26" (1 April 2025 to 31 March 2026), by issue date (start
 * date when no issue date was recorded). agentId: "none" lists policies without an agent.
 * subProduct: Health cover type, Motor cover type or the Other category (policy.details).
 */
const filterFields = {
  search: z.string().max(100).optional(),
  status: z.enum(POLICY_STATUSES).optional(),
  type: z.enum(POLICY_TYPES).optional(),
  customerId: objectId.optional(),
  insuranceCompanyId: objectId.optional(),
  subProduct: z.string().trim().max(60).optional(),
  /** Insurance Type Master code. */
  insuranceType: z.string().trim().regex(/^[A-Za-z0-9_-]{2,40}$/).optional(),
  /** Insurer group (platform catalogue), e.g. every HDFC company. */
  insurerGroupId: objectId.optional(),
  agentId: z.union([objectId, z.literal('none')]).optional(),
  imd: z.string().trim().max(120).optional(),
  familyGroupId: objectId.optional(),
  issueFrom: date.optional(),
  issueTo: date.optional(),
  startFrom: date.optional(),
  startTo: date.optional(),
  endFrom: date.optional(),
  endTo: date.optional(),
  fy: z.string().regex(/^\d{4}-\d{2}$/, 'Use e.g. 2025-26').optional(),
};

/** Policy table columns that can be sorted on the server. */
export const POLICY_SORT_FIELDS = ['policyNumber', 'insurer', 'premiumPaise', 'sumInsuredPaise', 'issueDate', 'startDate', 'endDate', 'status'] as const;

export const listPoliciesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  // Column sort for the policy table (optional; default newest first).
  sortBy: z.enum(POLICY_SORT_FIELDS).optional(),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
  ...filterFields,
});

export const exportPoliciesQuerySchema = z.object({ sortBy: z.enum(POLICY_SORT_FIELDS).optional(), sortDir: z.enum(['asc', 'desc']).default('asc'), ...filterFields });

/** Assign (agentId) or remove (null) the policy's agent. */
export const assignAgentSchema = z.object({ agentId: objectId.nullable() }).strict();

export type CreatePolicyInput = z.infer<typeof createPolicySchema>;
export type UpdatePolicyInput = z.infer<typeof updatePolicySchema>;
export type ListPoliciesQuery = z.infer<typeof listPoliciesQuerySchema>;
export type PolicyFilters = z.infer<typeof exportPoliciesQuerySchema>;
