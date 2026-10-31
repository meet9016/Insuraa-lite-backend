/**
 * Zod schemas for the staff module: updating a member's organization profile.
 * No email, password or other global account fields can be set here.
 */
import { z } from 'zod';
import { EMPLOYMENT_STATUSES } from './staffProfile.model.js';

export const updateStaffProfileSchema = z
  .object({
    designation: z.string().trim().max(100).optional(),
    employeeCode: z.string().trim().min(1).max(40).optional(),
    branch: z.string().trim().max(100).optional(),
    department: z.string().trim().max(100).optional(),
    joiningDate: z.string().date('Use YYYY-MM-DD').optional(),
    employmentStatus: z.enum(EMPLOYMENT_STATUSES).optional(),
    workPhone: z.string().trim().max(20).optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

export type UpdateStaffProfileInput = z.infer<typeof updateStaffProfileSchema>;
