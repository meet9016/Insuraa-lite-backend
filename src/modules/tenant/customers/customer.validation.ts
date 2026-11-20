/**
 * Zod schemas for customer create, update and list query.
 * Unknown fields (including tenantId) are stripped from the body.
 */
import { z } from 'zod';

/** Optional email: a valid address, or empty / left out (policy PDFs often mask it). */
const optionalEmail = z.union([z.string().trim().toLowerCase().email('Enter a valid email or leave it empty'), z.literal('')]).optional();

const optText = (max: number) => z.string().trim().max(max).optional();

export const CUSTOMER_TYPES = ['Individual', 'Corporate'] as const;
export const MARITAL_STATUSES = ['Single', 'Married', 'Divorced', 'Widowed'] as const;

export const createCustomerSchema = z.object({
  /** Shown name: the person's full name, or the company name for a corporate customer. */
  name: z.string().min(2, 'Name must be at least 2 characters'),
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
  phone: z.string().min(7, 'Phone number must be at least 7 digits'),
  /** PAN (optional): 5 letters, 4 digits, 1 letter; an empty value removes it on update. */
  pan: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^([A-Z]{5}[0-9]{4}[A-Z])?$/, 'Enter a valid PAN (e.g. ABCDE1234F)')
    .optional()
    .transform((v) => v || undefined),
  dateOfBirth: z.string().optional(),
  gender: z.enum(['Male', 'Female', 'Other']).optional(),
  address: z
    .object({
      street: z.string().optional(),
      city: z.string().optional(),
      state: z.string().optional(),
      zipCode: z.string().optional(),
      country: z.string().optional(),
    })
    .optional(),
  status: z.enum(['Lead', 'Active', 'Inactive']).default('Active'),
  notes: z.string().optional(),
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
});
export const checkDuplicatesSchema = z
  .object({ name: z.string().trim().max(120).optional(), phone: z.string().trim().max(30).optional(), email: z.string().trim().max(120).optional(), dateOfBirth: z.string().max(20).optional() })
  .strict();
export const mergeCustomerSchema = z.object({ intoId: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id') }).strict();
