/**
 * Request schemas for super admin user management (/api/v1/platform/users).
 */
import { z } from 'zod';
import { paginationQuery } from '../../../core/validation/common.js';

export const listUsersQuery = paginationQuery;

export const updateUserStatusSchema = z.object({
  status: z.enum(['active', 'blocked']),
});

/** No password is accepted: the user receives a reset link and chooses their own. */
export const resetPasswordSchema = z.object({}).strict();

export type ListUsersQuery = z.infer<typeof listUsersQuery>;
