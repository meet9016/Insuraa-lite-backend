/**
 * Request schemas of the customer app's read-only agency data. Strict: a customerId, tenantId or any
 * other unexpected parameter is refused, so the owner can't be steered from the request.
 */
import { z } from 'zod';
import { objectId } from '../../core/validation/common.js';
import { POLICY_STATUSES, POLICY_TYPES } from '../tenant/policies/policy.model.js';

const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(20);

export const idParams = z.object({ id: objectId }).strict();
export const memberParams = z.object({ memberId: objectId }).strict();
export const documentParams = z.object({ id: objectId, documentId: z.string().regex(/^[a-f0-9]{32}$/, 'Invalid document id') }).strict();
export const documentQuery = z.object({ disposition: z.enum(['inline', 'attachment']).default('inline') }).strict();

export const listPoliciesQuery = z
  .object({ status: z.enum(POLICY_STATUSES.filter((s) => s !== 'Draft') as [string, ...string[]]).optional(), type: z.enum(POLICY_TYPES).optional(), page, limit })
  .strict();
export const listClaimsQuery = z.object({ open: z.enum(['true', 'false']).optional(), page, limit }).strict();

export type ListPoliciesQuery = Omit<z.infer<typeof listPoliciesQuery>, 'status'> & { status?: Exclude<(typeof POLICY_STATUSES)[number], 'Draft'> };
export type ListClaimsQuery = z.infer<typeof listClaimsQuery>;
export type DocumentQuery = z.infer<typeof documentQuery>;
