/**
 * Zod schemas for the Super Admin infrastructure endpoints (provisioning jobs, organizations).
 */
import { z } from 'zod';
import { PROVISIONING_STATUSES } from './atlasRegistry.shared.js';

export const listJobsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(PROVISIONING_STATUSES).optional(),
  search: z.string().max(100).optional(),
});

export const registerOrganizationSchema = z
  .object({
    atlasOrgId: z.string().regex(/^[0-9a-f]{24}$/, 'Must be a 24-character hexadecimal Atlas organization ID'),
    name: z.string().trim().min(1).max(64),
    serviceAccountClientId: z.string().regex(/^mdb_sa_id_\S+$/, 'Must start with mdb_sa_id_'),
    serviceAccountSecret: z.string().regex(/^\S{16,}$/, 'At least 16 characters, no spaces'),
    projectSoftLimit: z.number().int().min(1).max(250).optional(),
  })
  .strict();

export const updateOrganizationSchema = z
  .object({
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
    projectSoftLimit: z.number().int().min(1).max(250).optional(),
  })
  .strict();

export type ListJobsQuery = z.infer<typeof listJobsQuery>;
