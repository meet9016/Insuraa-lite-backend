/**
 * Zod schemas for the list of policy readings and for saving review corrections. The corrections are
 * the review form as the user left it: they are checked again in full when the policy is saved.
 */
import { z } from 'zod';

const MAX_REVIEW_BYTES = 200_000;

export const listExtractionsQuerySchema = z.object({
  view: z.enum(['all', 'active', 'review', 'failed', 'saved']).default('all'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const reviewDraftSchema = z
  .object({
    values: z.record(z.string().max(60), z.unknown()).refine((v) => JSON.stringify(v).length <= MAX_REVIEW_BYTES, 'This draft is too large to save'),
  })
  .strict();

export type ListExtractionsQuery = z.infer<typeof listExtractionsQuerySchema>;
