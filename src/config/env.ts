import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  PORT: z.string().default('5000').transform((val) => parseInt(val, 10)),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  CLIENT_URL: z.string().default('http://localhost:3000'),
  SUPERADMIN_CLIENT_URL: z.string().default('http://localhost:3004'),
  MONGODB_URI: z.string().default('mongodb://localhost:27017/insuraa-lite'),
  JWT_SECRET: z.string().min(10, 'JWT_SECRET must be at least 10 characters').default('super-secret-jwt-key-change-in-production-min-32-chars-long'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  JWT_REFRESH_SECRET: z.string().min(10, 'JWT_REFRESH_SECRET must be at least 10 characters').default('super-secret-refresh-key-change-in-production-min-32'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('30d'),
  RATE_LIMIT_WINDOW_MS: z.string().default('900000').transform((val) => parseInt(val, 10)),
  RATE_LIMIT_MAX_REQUESTS: z.string().default('100').transform((val) => parseInt(val, 10)),
  ATLAS_ORG_ID: z.string().default('6ae465d5079a81234a089086'),
  ATLAS_PUBLIC_KEY: z.string().default(''),
  ATLAS_PRIVATE_KEY: z.string().default(''),
  ATLAS_BACKING_PROVIDER: z.string().default('AWS'),
  ATLAS_REGION: z.string().default('AP_SOUTH_1'),
  ATLAS_INSTANCE_SIZE: z.string().default('M0'),
  ENCRYPTION_SECRET: z.string().min(32).default('0b75961050a0c02d6e279dedf5ffeb4b8db18203eba317e1678c73dcde3d1eac'),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error('❌ Invalid environment variables:', parsedEnv.error.format());
  process.exit(1);
}

export const env = parsedEnv.data;

