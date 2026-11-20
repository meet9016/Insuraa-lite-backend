/**
 * Disposable backend for developing and testing the Insuraa Customer app (npm run dev:customer-sandbox).
 *
 * Starts its OWN in-memory MongoDB replica set, seeds the demo data (src/scripts/seed.ts: agencies
 * "Client One Insurance" and "Client Two Brokers", owner1@insuraa.com / owner2@insuraa.com, password
 * password123) and runs the real API until stopped (Ctrl+C). Nothing touches a real database: NODE_ENV
 * is test, so .env is not loaded.
 *
 * Emails (invitations, OTP codes) go to the development outbox: GET /api/dev/outbox?to=<email>.
 * Environment:
 *   SANDBOX_PORT        default 5000 (the Android emulator reaches it at http://10.0.2.2:5000)
 *   SANDBOX_ACCESS_TTL  access-token lifetime, default 15m (the Flutter contract test uses 5s to
 *                       exercise automatic refresh)
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.SANDBOX_PORT ?? 5000);
const base = `http://localhost:${PORT}/api`;

try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it (or set SANDBOX_PORT) and retry.`);
  process.exit(1);
} catch {
  // free
}

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const env = {
  ...process.env,
  PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_sandbox_test'),
  PORT: String(PORT),
  NODE_ENV: 'test',
  APP_ENV: 'test',
  JWT_EXPIRES_IN: process.env.SANDBOX_ACCESS_TTL ?? '15m',
  RUN_JOBS: 'false',
  PINCODE_PROVIDER: 'disabled',
  AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
  CUSTOMER_APP_LINK_BASE: process.env.CUSTOMER_APP_LINK_BASE ?? 'https://localhost',
};

await new Promise((resolve, reject) => {
  const seed = spawn('npx', ['tsx', 'src/scripts/seed.ts'], { cwd: backend, env, shell: true, stdio: 'inherit' });
  seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited with ${code}`))));
});

const server = spawn('npx', ['tsx', 'src/server.ts'], { cwd: backend, env, shell: true, stdio: ['ignore', 'ignore', 'inherit'] });
for (let i = 0; i < 120; i++) {
  try {
    await fetch(`${base}/health`);
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 500));
  }
}
console.log(`Customer app sandbox ready on http://localhost:${PORT} (access tokens: ${env.JWT_EXPIRES_IN}). Ctrl+C to stop.`);

const stop = async () => {
  server.kill();
  await rs.stop({ doCleanup: true, force: true });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', async (code) => {
  console.error(`API process exited (${code}).`);
  await rs.stop({ doCleanup: true, force: true });
  process.exit(code ?? 1);
});
