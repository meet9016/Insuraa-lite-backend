import { z } from 'zod';

export const createPolicySchema = z.object({
  policyNumber: z.string().min(3, 'Policy number is required').trim(),
  customerId: z.string().min(1, 'Valid Customer ID is required'),
  policyType: z.enum([
    'Health',
    'Motor',
    'Life',
    'Term Life',
    'Travel',
    'Home',
    'Commercial',
  ]),
  insurerName: z.string().min(2, 'Insurer name is required').trim(),
  planName: z.string().min(2, 'Plan name is required').trim(),
  premiumAmount: z.number().min(0, 'Premium amount must be positive'),
  coverageAmount: z.number().min(0, 'Coverage amount must be positive'),
  paymentFrequency: z
    .enum(['Monthly', 'Quarterly', 'Half-Yearly', 'Yearly', 'One-Time'])
    .default('Yearly'),
  startDate: z.string().min(1, 'Start date is required'),
  endDate: z.string().min(1, 'End date is required'),
  status: z
    .enum(['Active', 'Expiring Soon', 'Expired', 'Pending', 'Cancelled'])
    .default('Active'),
  notes: z.string().optional(),
});

export const updatePolicySchema = createPolicySchema.partial();

export type CreatePolicyInput = z.infer<typeof createPolicySchema>;
export type UpdatePolicyInput = z.infer<typeof updatePolicySchema>;

