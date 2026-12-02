/**
 * Zod schemas for customer create, update and list query.
 * Unknown fields (including tenantId) are stripped from the body.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { NOTE_TYPES } from '../customerNotes/customerNote.model.js';
import { GROUP_TYPES, RELATIONSHIPS } from '../familyGroups/familyGroup.model.js';
import { CODE_PATTERN } from '../codes/codes.js';
import { mobileOrMasked, notFutureDate, optionalPincode } from '../../../core/validation/fields.js';

/** Optional email: a valid address, or empty / left out (policy PDFs often mask it). */
const optionalEmail = z.union([z.string().trim().toLowerCase().email('Enter a valid email or leave it empty'), z.literal('')]).optional();

const optText = (max: number) => z.string().trim().max(max).optional();

export const CUSTOMER_TYPES = ['Individual', 'Corporate'] as const;
export const MARITAL_STATUSES = ['Single', 'Married', 'Divorced', 'Widowed'] as const;

export const createCustomerSchema = z.object({
  /** Shown name: the person's full name, or the company name for a corporate customer. */
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(150),
  customerType: z.enum(CUSTOMER_TYPES).optional(),
  firstName: optText(80),
  middleName: optText(80),
  lastName: optText(80),
  companyName: optText(150),
  /** How the customer came to the agency (walk-in, reference, ...). */
  source: optText(60),
  height: optText(20),
  weightKg: z.number().min(1).max(400).nullable().optional(),
  maritalStatus: z.enum(MARITAL_STATUSES).optional(),
  education: optText(60),
  /** Aadhaar: 12 digits; only the last 4 are kept (aadhaarLast4). */
  aadhaar: z.string().trim().regex(/^(\d{12})?$/, 'Enter the 12-digit Aadhaar number').optional(),
  /** Staff only: the agent this customer belongs to (null: the company). */
  agentId: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid agent').nullable().optional(),
  email: optionalEmail.transform((v) => v || undefined),
  /** A full Indian mobile, or masked as printed on a policy PDF. */
  phone: mobileOrMasked,
  /** PAN (optional): 5 letters, 4 digits, 1 letter; an empty value removes it on update. */
  pan: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^([A-Z]{5}[0-9]{4}[A-Z])?$/, 'Enter a valid PAN (e.g. ABCDE1234F)')
    .optional()
    .transform((v) => v || undefined),
  dateOfBirth: notFutureDate.or(z.literal('')).optional(),
  gender: z.enum(['Male', 'Female', 'Other']).optional(),
  address: z
    .object({
      street: optText(300),
      city: optText(100),
      state: optText(100),
      zipCode: optionalPincode.optional(),
      country: optText(60),
    })
    .optional(),
  status: z.enum(['Lead', 'Active', 'Inactive']).default('Active'),
  notes: optText(2000),
});

/** Update: an empty email removes it. */
export const updateCustomerSchema = createCustomerSchema.partial().extend({ email: optionalEmail });

export const listCustomersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  search: z.string().max(100).optional(),
  status: z.enum(['Lead', 'Active', 'Inactive']).optional(),
});

export type CreateCustomerInput = z.infer<typeof createCustomerSchema>;
export type UpdateCustomerInput = z.infer<typeof updateCustomerSchema>;
export type ListCustomersQuery = z.infer<typeof listCustomersQuerySchema>;

export const bookQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(12),
  search: z.string().trim().max(100).optional(),
  filter: z.enum(['all', 'multi', 'renewals', 'overdue', 'unreachable']).default('all'),
  sort: z.enum(['premium', 'name', 'policies', 'renewal', 'newest']).default('premium'),
  // Optional direction from a column header; without it each sort keeps its usual direction.
  dir: z.enum(['asc', 'desc']).optional(),
  /** Agent of one of the customer's policies, or the customer's owner; none: no agent at all. */
  agentId: z.union([objectId, z.literal('none')]).optional(),
  /** A group code, or none: customers without a group. */
  groupCode: z.string().trim().max(20).optional(),
  status: z.enum(['Lead', 'Active', 'Inactive']).optional(),
  /** Insurance Type Master code of one of the customer's policies. */
  insuranceType: z.string().trim().max(40).optional(),
  active: z.enum(['yes', 'no']).optional(),
  /** Open renewals ending within 30 / 60 / 90 days, or overdue. */
  renewal: z.enum(['30', '60', '90', 'overdue']).optional(),
  createdFrom: z.string().date('Use YYYY-MM-DD').optional(),
  createdTo: z.string().date('Use YYYY-MM-DD').optional(),
});

const EVENT_KINDS = ['note', 'followup', 'renewal', 'policy', 'document', 'customer'] as const;
export const timelineQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  /** Comma-separated kinds; left out: all. */
  kinds: z
    .string()
    .max(80)
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(z.enum(EVENT_KINDS)))
    .optional(),
  noteType: z.enum(NOTE_TYPES).optional(),
  policyId: objectId.optional(),
  search: z.string().trim().max(100).optional(),
});
export type TimelineQuery = z.infer<typeof timelineQuerySchema>;

/** Put a customer in an existing group (groupId) or a new one (newGroup). */
export const assignGroupSchema = z
  .object({
    groupId: objectId.optional(),
    newGroup: z.object({ name: z.string().trim().min(2, 'Enter the group name').max(120), groupType: z.enum(GROUP_TYPES).default('Family'), code: z.string().trim().toUpperCase().regex(CODE_PATTERN, 'Use 2 to 20 letters, digits or dashes').optional() }).strict().optional(),
    relationship: z.enum(RELATIONSHIPS).default('Other'),
    movePolicies: z.boolean().default(false),
  })
  .strict()
  .refine((v) => !!v.groupId !== !!v.newGroup, 'Choose a group or enter a new one.');
export type AssignGroupInput = z.infer<typeof assignGroupSchema>;
export const checkDuplicatesSchema = z
  .object({ name: z.string().trim().max(120).optional(), phone: z.string().trim().max(30).optional(), email: z.string().trim().max(120).optional(), dateOfBirth: z.string().max(20).optional() })
  .strict();
export const mergeCustomerSchema = z.object({ intoId: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id') }).strict();
