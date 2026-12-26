/**
 * The browser origins allowed to call the API: the two configured frontends, plus local dev
 * ports outside production. Shared by CORS (app.ts) and the CSRF guard.
 */
import { env } from '../../config/env.js';

const DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
  'http://localhost:3002',
  'http://127.0.0.1:3002',
  'http://localhost:3003',
  'http://127.0.0.1:3003',
  'http://localhost:3004',
  'http://127.0.0.1:3004',
];

export const allowedOrigins = (): string[] => [env.CLIENT_URL, env.SUPERADMIN_CLIENT_URL, ...(env.NODE_ENV === 'production' ? [] : DEV_ORIGINS)];
