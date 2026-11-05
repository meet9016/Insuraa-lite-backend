/**
 * Request schemas for customer portal links (staff / agents) and the public portal.
 */
import { z } from 'zod';

/** Creating / regenerating a link: an optional PIN of the user's choice (else a random 6-digit one). */
export const portalLinkSchema = z.object({ pin: z.string().regex(/^\d{4,8}$/, 'Use 4–8 digits').optional() }).strict();

/** The customer opening their link. */
export const portalSessionSchema = z.object({ token: z.string().min(40).max(120), pin: z.string().regex(/^\d{4,8}$/, 'Enter your PIN') }).strict();
