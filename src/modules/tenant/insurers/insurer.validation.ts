/**
 * Request schemas for the company's insurance companies and plans (/api/v1/app/insurers).
 */
import { z } from 'zod';

/** Body of "add a company" and "add a plan": just the name. */
export const insurerNameSchema = z.object({ name: z.string().trim().min(2, 'Enter at least 2 characters').max(120) }).strict();

export type InsurerNameBody = z.infer<typeof insurerNameSchema>;

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
export const fromCatalogSchema = z.object({ catalogInsurerId: objectId }).strict();
export const updateCompanySchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    active: z.boolean().optional(),
    aliases: z.array(z.string().trim().min(2).max(160)).max(30).optional(),
    catalogInsurerId: objectId.nullable().optional(),
  })
  .strict();
export const mergeCompanySchema = z.object({ intoId: objectId }).strict();
export const matchNameSchema = z.object({ name: z.string().trim().min(1).max(200) }).strict();
