/**
 * Request schemas for policy credits (/api/v1/app/policy-credits).
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { MAX_ALLOCATION } from '../../platform/extractions/policyCredits.service.js';

export const allocationParams = z.object({ membershipId: objectId });

export const allocationSchema = z
  .object({ allocated: z.number({ error: 'Enter the number of credits' }).int('Use a whole number').min(0, 'Credits cannot be negative').max(MAX_ALLOCATION) })
  .strict();

export type AllocationBody = z.infer<typeof allocationSchema>;
