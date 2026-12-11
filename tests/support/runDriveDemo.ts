/**
 * `npm run dev:drive-demo`: a throw-away local stack to try the Google Drive flow in a browser, with
 * MADE-UP data only. Nothing here can reach a real database or the real Google:
 * - an in-memory MongoDB (gone when this process stops), NODE_ENV=test (no .env is read, emails go
 *   to the in-memory outbox);
 * - the backend on http://localhost:5000 with GOOGLE_DRIVE_STORAGE_MODE=mock;
 * - the fake Google (consent screen + Drive) on http://127.0.0.1:4455;
 * - the background copy every 5 seconds (instead of every minute), and the hourly purge on demand;
 * - a control page on http://127.0.0.1:4456 to simulate Drive problems:
 *     GET /state      the fake Drive's folders and files (names, parents, trashed, size)
 *     POST /full      the Drive is full (uploads refused, quota at 100 %)
 *     POST /room      space again
 *     POST /revoke    the user removed Insuraa's access in their Google account
 *     POST /fail?n=6  the next n uploads fail with a non-retryable error (to reach "copy failed")
 *     POST /corrupt   the next file stored by Google is changed (checksum mismatch)
 *     POST /purge     run the purge of deleted documents now, as if their retention period had ended
 * Then run the frontend: NEXT_PUBLIC_API_URL=http://localhost:5000/api npm run dev, and sign in as
 *   owner@drive-demo.test / Demo#Drive2026   (agency owner: storage.manage)
 *   staff@drive-demo.test / Demo#Drive2026   (staff: no storage.manage)
 * It refuses to start with APP_ENV/NODE_ENV=production.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { MOCK_CLIENT_ID } from './mockGoogleDrive.js';
import { serveMockGoogleDrive } from './runMockGoogleDrive.js';

if (process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production') {
  console.error('The Drive demo stack is for local development only.');
  process.exit(1);
}

async function main() {
  const API_PORT = Number(process.env.DEMO_API_PORT ?? 5000);
  const PASSWORD = 'Demo#Drive2026';
  const dirs = ['docs', 'policy', 'tmp'].map((n) => fs.mkdtempSync(path.join(os.tmpdir(), `insuraa-drive-demo-${n}-`)));

  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const google = await serveMockGoogleDrive(4455);
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PORT: String(API_PORT),
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_drivedemo_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    RUN_JOBS: 'false',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    PINCODE_PROVIDER: 'disabled',
    CUSTOMER_DOCUMENTS_DIR: dirs[0],
    POLICY_DOCUMENTS_DIR: dirs[1],
    CUSTOMER_UPLOAD_TMP_DIR: dirs[2],
    CLIENT_URL: 'http://localhost:3000',
    // A browser walk-through reloads lists many times; the demo is local-only.
    RATE_LIMIT_MAX_REQUESTS: '100000',
    GOOGLE_DRIVE_STORAGE_MODE: 'mock',
    GOOGLE_DRIVE_API_BASE_URL: google.url,
    GOOGLE_OAUTH_CLIENT_ID: MOCK_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: 'local-mock-secret-not-real',
    GOOGLE_DRIVE_OAUTH_REDIRECT_URI: `http://localhost:${API_PORT}/api/v1/storage/google-drive/callback`,
  });

  await import('../../src/modules/platform/models.js');
  const ctx = await import('../../src/core/context/requestContext.js');
  const TenantService = await import('../../src/modules/platform/tenants/tenant.service.js');
  const { User } = await import('../../src/modules/platform/users/user.model.js');
  const { Membership } = await import('../../src/modules/platform/memberships/membership.model.js');
  const { legacyModels } = await import('../../src/core/db/tenantModels.js');
  const { runDriveSync } = await import('../../src/jobs/driveSync.job.js');
  const { purgeDeletedDocuments } = await import('../../src/jobs/customerVault.job.js');
  const { getVaultStore } = await import('../../src/modules/tenant/vault/vault.storage.js');
  const { createApp } = await import('../../src/app.js');

  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();

  // ---- made-up data ----
  const { tenant } = await ctx.runAsPlatform(() => TenantService.createTenantWithOwner({ tenantName: 'Demo Insurance Agency', owner: { name: 'Demo Owner', email: 'owner@drive-demo.test', password: PASSWORD }, enforceSingleTrial: false }));
  const owner = (await User.findOne({ email: 'owner@drive-demo.test' }).lean())!;
  const staff = await User.create({ name: 'Demo Staff', email: 'staff@drive-demo.test', password: PASSWORD });
  await Membership.create({ userId: staff._id, tenantId: tenant._id, role: 'staff', status: 'active', joinedAt: new Date() });
  await ctx.runWithContext({ tenantId: tenant._id, models: legacyModels(), permissions: [] }, async () => {
    const { Customer, Policy, CustomerFile } = legacyModels();
    const c = await Customer.create({ name: 'Test Customer', phone: '9000000001', email: 'test.customer@drive-demo.test', createdBy: owner._id });
    await Customer.create({ name: 'Second Customer', phone: '9000000002', createdBy: owner._id });
    await Policy.create({ policyNumber: 'POL-DEMO-001', customerId: c._id, type: 'Health', insurer: 'Demo Insurer', sumInsuredPaise: 50_000_000, premiumPaise: 1_500_000, startDate: new Date(), endDate: new Date(Date.now() + 365 * 86_400_000), status: 'Active', createdBy: owner._id, updatedBy: owner._id });
    // A document stored on the server BEFORE Google Drive is connected (must stay there).
    const bytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    const src = path.join(dirs[2], 'existing.pdf');
    fs.writeFileSync(src, bytes);
    const _id = new mongoose.Types.ObjectId();
    const storageKey = await getVaultStore().put({ tenantId: tenant._id.toString(), customerId: c._id.toString(), documentId: _id.toString(), versionId: new mongoose.Types.ObjectId().toString() }, src);
    await CustomerFile.create({ _id, customerId: c._id, category: 'KYC', name: 'Existing server document', storageKey, mimeType: 'application/pdf', sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), createdBy: owner._id, updatedBy: owner._id });
  });

  const server = createApp().listen(API_PORT, () => console.log(`Backend (Drive mock mode) on http://localhost:${API_PORT}/api`));

  // ---- background copy every 5 seconds ----
  let syncing = false;
  setInterval(() => {
    if (syncing) return;
    syncing = true;
    runDriveSync()
      .catch((e) => console.warn('copy run failed:', (e as Error).message))
      .finally(() => {
        syncing = false;
      });
  }, 5000).unref();

  // ---- control page ----
  const drive = google.drive;
  const control = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (body: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body, null, 2));
    };
    if (req.method === 'GET' && url.pathname === '/state') {
      const byId = new Map([...drive.files.values()].map((f) => [f.id, f]));
      const pathOf = (id: string): string => {
        const f = byId.get(id);
        if (!f) return '';
        const parent = f.parents[0];
        return parent && byId.has(parent) ? `${pathOf(parent)}/${f.name}` : f.name;
      };
      const documents = await ctx.runWithContext({ tenantId: tenant._id, models: legacyModels(), permissions: [] }, async () =>
        (await legacyModels().CustomerFile.find({}, { name: 1, driveSync: 1, 'location.provider': 1 }).lean()).map((d: any) => ({
          name: d.name,
          provider: d.location?.provider ?? 'server',
          sync: d.driveSync ? { state: d.driveSync.state, attempts: d.driveSync.attempts, lastError: d.driveSync.lastError, nextAttemptAt: d.driveSync.nextAttemptAt } : null,
        })),
      );
      return send({
        documents,
        quota: drive.quota,
        files: [...drive.files.values()].map((f) => ({ path: pathOf(f.id), folder: f.mimeType.endsWith('folder'), trashed: f.trashed, bytes: f.bytes.length, md5: crypto.createHash('md5').update(f.bytes).digest('hex') })),
      });
    }
    if (req.method !== 'POST') return send({ error: 'POST /full | /room | /revoke | /fail?n= | /corrupt | /purge, GET /state' });
    if (url.pathname === '/full') {
      drive.quota = { limit: '1000000', usage: '1000000', usageInDrive: '900000' };
      drive.fail(/^(POST \/upload\/drive\/v3\/files|POST \/drive\/v3\/files)$/, 403, { body: { error: { code: 403, errors: [{ reason: 'storageQuotaExceeded' }] } }, times: 1000 });
      return send({ ok: 'Drive is full' });
    }
    if (url.pathname === '/room') {
      drive.quota = { limit: String(15 * 1024 ** 3), usage: String(2 * 1024 ** 3), usageInDrive: String(1024 ** 3) };
      drive.clearFaults();
      // Copies waiting because of "full" are retried an hour later; bring that forward for the demo.
      await legacyModelsNow();
      return send({ ok: 'Space again; waiting copies brought forward' });
    }
    if (url.pathname === '/revoke') {
      drive.revokeAll();
      return send({ ok: 'Access revoked at Google' });
    }
    if (url.pathname === '/fail') {
      drive.fail(/^POST \/upload\/drive\/v3\/files$/, 400, { body: { error: { code: 400, errors: [{ reason: 'badRequest' }] } }, times: Number(url.searchParams.get('n') ?? 6) });
      await legacyModelsNow(true);
      return send({ ok: 'Next uploads fail' });
    }
    if (url.pathname === '/corrupt') {
      drive.corruptNextUpload = true;
      return send({ ok: 'Next stored file will be changed' });
    }
    if (url.pathname === '/purge') {
      await ctx.runWithContext({ tenantId: tenant._id, models: legacyModels(), permissions: [] }, async () => {
        await legacyModels().CustomerFile.updateMany({ deletedAt: { $ne: null }, purgedAt: null }, { $set: { purgeAfter: new Date(Date.now() - 1000) } });
      });
      return send({ purged: await ctx.runAsPlatform(() => purgeDeletedDocuments()) });
    }
    send({ error: 'unknown' });
  });

  /** Demo only: makes waiting copies due now (and, with fast, keeps retries immediate). */
  let fastRetries = false;
  async function legacyModelsNow(fast = false) {
    if (fast) fastRetries = true;
    await ctx.runWithContext({ tenantId: tenant._id, models: legacyModels(), permissions: [] }, async () => {
      await legacyModels().CustomerFile.updateMany({ 'driveSync.state': 'pending' }, { $set: { 'driveSync.nextAttemptAt': new Date() } });
    });
  }
  setInterval(() => {
    if (fastRetries) void legacyModelsNow();
  }, 2000).unref();

  control.listen(4456, '127.0.0.1', () => console.log('Demo control page on http://127.0.0.1:4456 (GET /state)'));
  console.log(`Fake Google on ${google.url}`);
  console.log(`Sign in at http://localhost:3000 as owner@drive-demo.test / ${PASSWORD} (or staff@drive-demo.test).`);

  const stop = async () => {
    server.close();
    control.close();
    await google.close();
    await mongoose.disconnect();
    await rs.stop({ doCleanup: true, force: true });
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
