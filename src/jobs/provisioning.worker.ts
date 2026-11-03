/**
 * Provisioning worker: claims due provisioning jobs and runs them (provisioning.service.ts).
 *
 * - Runs only when PROVISIONING_MODE is mock or atlas, and only where RUN_JOBS=true.
 * - Claiming is an atomic findOneAndUpdate that sets a lease (owner + expiry) on a job whose
 *   lease is free or expired, so two workers (or two processes) never run the same job.
 *   A crashed worker's lease simply expires and another worker continues from the saved step.
 * - The lease is renewed before every step; a worker that lost its lease stops.
 * - nudge() runs a tick immediately (e.g. right after a client is created); otherwise it polls
 *   every PROVISIONING_WORKER_INTERVAL_MS. stop() waits for the current tick.
 * - Also runs requested cleanups of failed jobs and Super Admin-confirmed client deletions (each
 *   claimed with its own lease), so they can wait for Atlas to finish deleting a cluster without
 *   blocking a request.
 * On start it registers the environment's Atlas organization, or updates its stored service-account
 * credentials when .env changed (ensureEnvOrganization). Only safe codes are logged, never values.
 * While running it writes a heartbeat (workers/workerHealth.ts) every few seconds, and removes it
 * first thing when stopping: a client deletion is accepted only while some worker's heartbeat is fresh.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import { Types } from 'mongoose';
import { env } from '../config/env.js';
import { describeError } from '../config/redact.js';
import { ProvisioningJob } from '../modules/platform/atlas/provisioningJob.model.js';
import * as ProvisioningService from '../modules/platform/atlas/provisioning.service.js';
import { Tenant } from '../modules/platform/tenants/tenant.model.js';
import * as TenantDeletionService from '../modules/platform/tenants/tenantDeletion.service.js';
import { ensureEnvOrganization, OrganizationConfigError } from '../modules/platform/atlas/atlasClientFactory.js';
import * as WorkerHealth from '../modules/platform/workers/workerHealth.js';
import { HEARTBEAT_EVERY_MS } from '../modules/platform/workers/workerHealth.js';

const LEASE_MS = 2 * 60 * 1000;
const MAX_JOBS_PER_TICK = 5;

export class ProvisioningWorker {
  readonly id = `${os.hostname().replace(/[^A-Za-z0-9._-]/g, '')}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`.slice(0, 128);
  private timer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private readonly startedAt = new Date();
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(private readonly leaseMs = LEASE_MS) {}

  async start(): Promise<void> {
    if (env.PROVISIONING_MODE === 'off') return;
    try {
      const result = await ensureEnvOrganization();
      if (result === 'credentials-updated') console.log('🔐 Atlas organization credentials updated from the environment (values not shown).');
      if (result === 'not-configured') console.warn('⚠️ ATLAS_ORG_ID and its service account are not configured: provisioning jobs will fail with ORGANIZATION_NOT_CONFIGURED.');
    } catch (error) {
      const reason = error instanceof OrganizationConfigError ? error.code : describeError(error);
      console.error(`Could not register the configured Atlas organization: ${reason}`);
    }
    await this.beat().catch((error) => console.error(`Worker heartbeat failed: ${describeError(error)}`));
    this.heartbeatTimer = setInterval(() => void this.beat().catch((error) => console.error(`Worker heartbeat failed: ${describeError(error)}`)), HEARTBEAT_EVERY_MS());
    this.heartbeatTimer.unref();
    this.timer = setInterval(() => this.nudge(), env.PROVISIONING_WORKER_INTERVAL_MS);
    this.timer.unref();
    this.nudge();
    console.log(`🛠️ Provisioning worker started (mode=${env.PROVISIONING_MODE}).`);
  }

  /** Records that this worker is running (also used by tests that drive tick() by hand). */
  async beat(): Promise<void> {
    if (this.stopped || env.PROVISIONING_MODE === 'off') return;
    await WorkerHealth.beat(this.id, this.startedAt);
  }

  /** Runs a tick now (or right after the current one). */
  nudge(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.tick()
      .then(() => undefined)
      .catch((error) => console.error(`Provisioning worker tick failed: ${describeError(error)}`))
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.nudge();
        }
      });
  }

  /** Atomically takes one due job, or returns null. */
  async claim() {
    const now = new Date();
    return ProvisioningJob.findOneAndUpdate(
      {
        environment: env.APP_ENV,
        status: { $in: ['PENDING', 'PROVISIONING', 'WAITING_CAPACITY'] },
        $and: [
          { $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }] },
          { $or: [{ 'lease.expiresAt': null }, { 'lease.expiresAt': { $lte: now } }] },
        ],
      },
      { $set: { 'lease.owner': this.id, 'lease.expiresAt': new Date(now.getTime() + this.leaseMs) } },
      { sort: { nextRetryAt: 1, createdAt: 1 }, returnDocument: 'after' }
    ).lean();
  }

  /** Atomically takes one due cleanup of a failed job, or returns null. */
  async claimCleanup() {
    const now = new Date();
    return ProvisioningJob.findOneAndUpdate(
      {
        environment: env.APP_ENV,
        status: 'FAILED_NEEDS_REVIEW',
        'cleanup.status': { $in: ['PENDING', 'IN_PROGRESS'] },
        $and: [
          { $or: [{ 'cleanup.nextAttemptAt': null }, { 'cleanup.nextAttemptAt': { $lte: now } }] },
          { $or: [{ 'lease.expiresAt': null }, { 'lease.expiresAt': { $lte: now } }] },
        ],
      },
      { $set: { 'lease.owner': this.id, 'lease.expiresAt': new Date(now.getTime() + this.leaseMs) } },
      { sort: { 'cleanup.nextAttemptAt': 1, updatedAt: 1 }, returnDocument: 'after' }
    ).lean();
  }

  /** Atomically takes one due client deletion (confirmed by a Super Admin), or returns null. */
  async claimDeletion() {
    const now = new Date();
    return Tenant.findOneAndUpdate(
      {
        'lifecycle.state': 'DELETION_IN_PROGRESS',
        'lifecycle.deletion.nextAttemptAt': { $ne: null, $lte: now },
        $or: [{ 'lifecycle.deletion.lease.expiresAt': null }, { 'lifecycle.deletion.lease.expiresAt': { $lte: now } }],
      },
      { $set: { 'lifecycle.deletion.lease': { owner: this.id, expiresAt: new Date(now.getTime() + this.leaseMs) } } },
      { sort: { 'lifecycle.deletion.nextAttemptAt': 1 }, returnDocument: 'after', projection: { _id: 1 } }
    ).lean();
  }

  private async renewDeletion(tenantId: Types.ObjectId): Promise<boolean> {
    const res = await Tenant.updateOne(
      { _id: tenantId, 'lifecycle.state': 'DELETION_IN_PROGRESS', 'lifecycle.deletion.lease.owner': this.id },
      { $set: { 'lifecycle.deletion.lease.expiresAt': new Date(Date.now() + this.leaseMs) } }
    );
    return res.matchedCount === 1;
  }

  /** Extends the lease if this worker still holds it. */
  private async renew(jobId: Types.ObjectId): Promise<boolean> {
    const res = await ProvisioningJob.updateOne(
      { _id: jobId, 'lease.owner': this.id },
      { $set: { 'lease.expiresAt': new Date(Date.now() + this.leaseMs) } }
    );
    return res.matchedCount === 1;
  }

  async tick(): Promise<number> {
    let processed = 0;
    for (; processed < MAX_JOBS_PER_TICK && !this.stopped; processed++) {
      const job = await this.claim();
      if (!job) break;
      await ProvisioningService.runJob(job._id, () => this.renew(job._id));
    }
    for (let cleaned = 0; cleaned < MAX_JOBS_PER_TICK && !this.stopped; cleaned++, processed++) {
      const job = await this.claimCleanup();
      if (!job) break;
      await ProvisioningService.runCleanup(job._id, () => this.renew(job._id));
    }
    for (let deleted = 0; deleted < MAX_JOBS_PER_TICK && !this.stopped; deleted++, processed++) {
      const tenant = await this.claimDeletion();
      if (!tenant) break;
      await TenantDeletionService.runDeletion(tenant._id, () => this.renewDeletion(tenant._id));
    }
    return processed;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.timer) clearInterval(this.timer);
    // Heartbeat removed BEFORE waiting for the current tick: from now on new deletions are refused.
    await WorkerHealth.remove(this.id).catch(() => undefined);
    await this.running;
  }
}

export const provisioningWorker = new ProvisioningWorker();
