import { z } from 'zod';

export const registerTenantSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters').max(100),
  email: z.string().email('Please provide a valid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  organizationName: z
    .string()
    .min(2, 'Organization name must be at least 2 characters')
    .max(100),
  phone: z.string().optional(),
  preferredRegion: z.string().optional().default('AP_SOUTH_1'),
  preferredProvider: z.string().optional().default('AWS'),
});

export type RegisterTenantInput = z.infer<typeof registerTenantSchema>;

