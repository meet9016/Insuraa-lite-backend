/**
 * Request schemas for the super admin client endpoints (/api/v1/platform/tenants).
 *
 * Used by tenant.routes.ts through validate(); the inferred types are used by tenant.service.ts.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { storedMobile } from '../../../core/validation/fields.js';
import { clientListFilters } from '../crm/crm.validation.js';

/** Search, lifecycle state and the CRM filters / sorts (crm.validation.ts clientListFilters). */
export const listTenantsQuery = clientListFilters;

export const createTenantSchema = z.object({
  companyName: z.string().min(2).max(150),
  // A 10-digit Indian mobile (stored as digits) or empty; free text such as "solar" is refused.
  phone: storedMobile.optional().transform((v) => v || undefined),
  // Same GSTIN format as self-registration, or empty.
  gstNumber: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^$|^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Enter a valid 15-character GSTIN')
    .optional()
    .transform((v) => v || undefined),
  // The owner is invited by email and chooses their own password; none is accepted here.
  owner: z
    .object({
      name: z.string().min(2).max(100).optional(),
      email: z.string().email(),
    })
    .strict(),
  // Trial length for this client (1-90 days), counted from when its workspace is ready. Default TRIAL_DAYS.
  trialDays: z.number().int().min(1).max(90).optional(),
});

/** Super Admin: suspend (with a reason) or reactivate a client. */
export const updateTenantStatusSchema = z
  .object({
    status: z.enum(['active', 'suspended']),
    reason: z.string().max(300).optional(),
  })
  .strict();

export const membershipStatusSchema = z.object({
  status: z.enum(['active', 'disabled']),
});

/** Permanent deletion: the Super Admin types the company name to confirm. */
/** GET /tenants/:id/audit: deletion = only the deletion trail; all = every entry about the client. */
export const tenantAuditQuery = z.object({
  category: z.enum(['deletion', 'all']).default('all'),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const confirmDeletionSchema = z.object({ confirmName: z.string().trim().min(1).max(150) }).strict();

export const extendTrialSchema = z.object({
  days: z.number().int().min(1).max(90),
});

export const assignPlanSchema = z.object({
  planId: objectId,
  periods: z.number().int().min(1).max(36).default(1),
  /** Amount received offline (bank transfer, cash). Omit for a complimentary plan. */
  amountInPaise: z.number().int().min(0).optional(),
  note: z.string().max(500).optional(),
});

export type ListTenantsQuery = z.infer<typeof listTenantsQuery>;
export type TenantAuditQuery = z.infer<typeof tenantAuditQuery>;
export type CreateTenantBody = z.infer<typeof createTenantSchema>;
export type AssignPlanBody = z.infer<typeof assignPlanSchema>;
