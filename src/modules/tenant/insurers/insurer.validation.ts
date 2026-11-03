/**
 * Request schemas for the company's insurance companies and plans (/api/v1/app/insurers).
 */
import { z } from 'zod';

/** Body of "add a company" and "add a plan": just the name. */
export const insurerNameSchema = z.object({ name: z.string().trim().min(2, 'Enter at least 2 characters').max(120) }).strict();

export type InsurerNameBody = z.infer<typeof insurerNameSchema>;
