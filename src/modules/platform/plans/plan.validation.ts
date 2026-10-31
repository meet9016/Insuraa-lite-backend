/**
 * Request schemas for plan management (/api/v1/platform/plans).
 *
 * Price and billing interval can only be set on create: changing them for clients who
 * already bought would rewrite history, so a new plan is created instead.
 */
import { z } from 'zod';

const limitsSchema = z.object({
  maxUsers: z.number().int().min(1).nullable(),
  maxCustomers: z.number().int().min(1).nullable(),
});

export const createPlanSchema = z.object({
  code: z.string().regex(/^[a-z0-9_]+$/, 'Use lowercase letters, numbers and _'),
  name: z.string().min(2).max(60),
  description: z.string().max(500).optional(),
  priceInPaise: z.number().int().min(0),
  interval: z.enum(['month', 'year']),
  limits: limitsSchema,
  features: z.array(z.string()).default([]),
  isPublic: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
});

export const updatePlanSchema = createPlanSchema
  .omit({ code: true, priceInPaise: true, interval: true })
  .partial()
  .extend({ isActive: z.boolean().optional() });

export type CreatePlanBody = z.infer<typeof createPlanSchema>;
export type UpdatePlanBody = z.infer<typeof updatePlanSchema>;
