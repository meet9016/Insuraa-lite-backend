/**
 * Request schema for the zero-touch save (POST /api/v1/app/policy-extractions/:id/save): the policy
 * fields as the policy form builds them (without the customer: the backend finds or creates it),
 * optionally a customer chosen by the user, and whether to set up the family tree.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { createPolicySchema } from '../policies/policy.validation.js';

export const autoSaveSchema = z
  .object({
    policy: createPolicySchema.omit({ customerId: true, extractionJobId: true }),
    customerId: objectId.optional(),
    family: z.enum(['auto', 'none']).default('auto'),
  })
  .strict();
