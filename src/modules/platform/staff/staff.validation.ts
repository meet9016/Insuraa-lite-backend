/**
 * Request schemas for Staff Management (/api/v1/platform/staff, super admin only).
 */
import { z } from 'zod';
import { objectId, paginationQuery } from '../../../core/validation/common.js';
import { PLATFORM_STAFF_ROLES } from './platformRoles.js';

/** The staff member must change it at their first sign-in. */
const temporaryPassword = z.string().min(8, 'At least 8 characters').max(128);
const phone = z.union([z.literal(''), z.string().trim().max(20).regex(/^[+\d][\d\s-]{5,19}$/, 'Invalid phone number')]).optional();

export const listStaffQuery = paginationQuery.extend({
  status: z.enum(['active', 'blocked']).optional(),
});

export const createStaffSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().email().max(200),
    phone,
    role: z.enum(PLATFORM_STAFF_ROLES).default('sales_executive'),
    password: temporaryPassword,
  })
  .strict();

export const updateStaffSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    phone,
    role: z.enum(PLATFORM_STAFF_ROLES).optional(),
  })
  .strict();

export const staffStatusSchema = z.object({ status: z.enum(['active', 'blocked']) }).strict();

export const staffPasswordSchema = z.object({ password: temporaryPassword }).strict();

/** Assign (staffId) or unassign (null) up to 100 clients at once. */
export const assignClientsSchema = z
  .object({
    tenantIds: z.array(objectId).min(1).max(100),
    staffId: objectId.nullable(),
  })
  .strict();

export const staffIdParams = z.object({ id: objectId });

export type ListStaffQuery = z.infer<typeof listStaffQuery>;
export type CreateStaffBody = z.infer<typeof createStaffSchema>;
export type UpdateStaffBody = z.infer<typeof updateStaffSchema>;
export type AssignClientsBody = z.infer<typeof assignClientsSchema>;
