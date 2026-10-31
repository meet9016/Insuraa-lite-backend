/**
 * Zod schemas for claims: create, update, status change and list query. Amounts are whole paise.
 * The claim number, customer link, history and creator are set by the server.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { CLAIM_STATUSES } from './claim.model.js';

const paise = z.number().int().min(0).max(1e13);
const date = z.string().date('Use YYYY-MM-DD');

export const createClaimSchema = z
  .object({
    policyId: objectId,
    /** Optional cross-check: must be the policy's own customer. */
    customerId: objectId.optional(),
    incidentDate: date,
    description: z.string().trim().min(5).max(4000),
    claimedAmountPaise: paise.min(1),
  })
  .strict();

export const updateClaimSchema = z
  .object({
    description: z.string().trim().min(5).max(4000).optional(),
    claimedAmountPaise: paise.min(1).optional(),
    incidentDate: date.optional(),
  })
  .strict();

export const claimStatusSchema = z
  .object({
    status: z.enum(CLAIM_STATUSES),
    approvedAmountPaise: paise.optional(),
    settledAmountPaise: paise.optional(),
    note: z.string().trim().max(2000).optional(),
  })
  .strict();

export const listClaimsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().max(100).optional(),
  status: z.enum(CLAIM_STATUSES).optional(),
  policyId: objectId.optional(),
  customerId: objectId.optional(),
});

export type CreateClaimInput = z.infer<typeof createClaimSchema>;
export type UpdateClaimInput = z.infer<typeof updateClaimSchema>;
export type ClaimStatusInput = z.infer<typeof claimStatusSchema>;
export type ListClaimsQuery = z.infer<typeof listClaimsQuerySchema>;
