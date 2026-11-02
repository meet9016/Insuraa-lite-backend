/**
 * Zod schemas for customer create, update and list query.
 * Unknown fields (including tenantId) are stripped from the body.
 */
import { z } from 'zod';

/** Optional email: a valid address, or empty / left out (policy PDFs often mask it). */
const optionalEmail = z.union([z.string().trim().toLowerCase().email('Enter a valid email or leave it empty'), z.literal('')]).optional();

export const createCustomerSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters'),
  email: optionalEmail.transform((v) => v || undefined),
  phone: z.string().min(7, 'Phone number must be at least 7 digits'),
  dateOfBirth: z.string().optional(),
  gender: z.enum(['Male', 'Female', 'Other']).optional(),
  address: z
    .object({
      street: z.string().optional(),
      city: z.string().optional(),
      state: z.string().optional(),
      zipCode: z.string().optional(),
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
