/**
 * Shared Zod building blocks used by several modules' *.validation.ts files.
 *
 * Exists so ObjectId checks and pagination rules are defined once.
 * Exports: objectId, objectIdParam, paginationQuery, escapeRegex.
 */
import { z } from 'zod';

/** A 24-character hex MongoDB ObjectId. */
export const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/** Route params like /:id. */
export const objectIdParam = z.object({ id: objectId });

/** ?page=&limit=&search= used by list endpoints. */
export const paginationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().max(100).optional(),
});

/** Escapes user input before it is used inside a RegExp search. */
export const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
