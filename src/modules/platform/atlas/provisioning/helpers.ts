/**
 * Small shared pieces of provisioning, used by the steps, the job runner and cleanup.
 *
 * - provisioningNames(): the names Insuraa gives one client's Atlas resources
 * - configuredClient(): an Atlas API client, only for the configured organization (ATLAS_ORG_ID)
 * - projectOwnership(): does an Atlas project really belong to this client?
 * - withTenantConnection(): a short-lived connection to the client's own database
 * - setTenantInfraStatus(), syncProvisioningLifecycle(), notifySuperAdmins(), releaseJobSlot() / releaseTenantSlots(), nudgeWorker()
 */
import mongoose, { Types } from 'mongoose';
import { env } from '../../../../config/env.js';
import { describeError } from '../../../../config/redact.js';
import { buildTenantUri } from '../../../../core/db/tenantDatabase.js';
import * as CredentialService from '../../credentials/credential.service.js';
import * as EmailService from '../../email/email.service.js';
import { User } from '../../users/user.model.js';
import { Tenant } from '../../tenants/tenant.model.js';
import { LifecycleState } from '../../tenants/tenantLifecycle.js';
import * as TenantLifecycleService from '../../tenants/tenantLifecycle.service.js';
import { lifecycleOf } from '../../tenants/tenantLifecycle.service.js';
import { AtlasApiError, AtlasClient, AtlasProjectInfo } from '../atlasClient.js';
import { getAtlasClient, requireOrganizationIsConfigured } from '../atlasClientFactory.js';
import { AtlasOrganization } from '../atlasOrganization.model.js';
import { AtlasCluster } from '../atlasCluster.model.js';
import { IProvisioningJob, ProvisioningJob } from '../provisioningJob.model.js';
import { withTransaction } from '../../../../core/db/transaction.js';
import { ProvisioningError } from './errors.js';

/** A provisioning job as loaded by the runner (saved after each step). */
export type JobDoc = mongoose.HydratedDocument<IProvisioningJob>;

/** What a step returns: finished, or "check again in waitMs" (e.g. the cluster is still starting). */
export type StepResult = { done: true } | { waitMs: number };
export const DONE: StepResult = { done: true };

/** Job statuses in which the worker still works on a job. */
export const ACTIVE_JOB_STATUSES = ['PENDING', 'PROVISIONING', 'WAITING_CAPACITY'];

const CLUSTER_NAME = 'insuraa-tenant';
const ENV_SHORT: Record<string, string> = { development: 'dev', production: 'prod', test: 'test' };

/** Names of one client's resources: project insuraa-<env>-<id>, cluster, database insuraa_<id>, user t_<id>. */
export const provisioningNames = (tenantId: Types.ObjectId | string) => {
  const id = tenantId.toString();
  return { projectName: `insuraa-${ENV_SHORT[env.APP_ENV]}-${id}`, clusterName: CLUSTER_NAME, databaseName: `insuraa_${id}`, databaseUser: `t_${id}` };
};

/** The Atlas client for `organizationId`, after checking it is the configured organization. */
export const configuredClient = async (organizationId: unknown): Promise<{ client: AtlasClient; atlasOrgId: string }> => {
  const org = await requireOrganizationIsConfigured(organizationId);
  return { client: await getAtlasClient(org), atlasOrgId: org.atlasOrgId };
};

/** What Atlas says about a project compared with what Insuraa expects for this client. */
export const projectOwnership = (info: AtlasProjectInfo, expected: { atlasOrgId: string; tenantId: string }) => {
  const tags = info.tags ?? [];
  return {
    orgMatches: info.orgId === expected.atlasOrgId,
    nameMatches: info.name === provisioningNames(expected.tenantId).projectName,
    tagMatches: tags.some((t) => t.key === 'insuraaTenant' && t.value === expected.tenantId) && tags.some((t) => t.key === 'insuraaEnv' && t.value === env.APP_ENV),
  };
};

/** For deletes: "already gone" is fine, anything else is an error. */
export const ignoreMissing = (e: unknown) => {
  if (!(e instanceof AtlasApiError && e.code === 'ATLAS_NOT_FOUND')) throw e;
};

/** Updates the client's workspace status. READY and LEGACY_SHARED (shared database) are never overwritten. */
/**
 * Keeps the client's lifecycle in step with its first provisioning: a failure needing review ->
 * PROVISIONING_FAILED, a retry -> PROVISIONING. Clients already in use (e.g. a shared-database
 * client being moved to its own database) are not affected.
 */
export const syncProvisioningLifecycle = async (tenantId: Types.ObjectId, failed: boolean, reason: string) => {
  const [to, from]: [LifecycleState, LifecycleState] = failed ? ['PROVISIONING_FAILED', 'PROVISIONING'] : ['PROVISIONING', 'PROVISIONING_FAILED'];
  const tenant = await Tenant.findById(tenantId).select('lifecycle infra status trial').lean();
  if (!tenant || lifecycleOf(tenant).state !== from) return;
  await TenantLifecycleService.transition(tenantId, to, { actor: { kind: 'worker', id: 'provisioning' }, from: [from], reason }).catch((error) => {
    if ((error as { code?: string }).code !== 'INVALID_LIFECYCLE_TRANSITION') throw error;
  });
};

export const setTenantInfraStatus = async (tenantId: Types.ObjectId, status: 'PENDING' | 'PROVISIONING' | 'WAITING_CAPACITY' | 'FAILED_NEEDS_REVIEW') => {
  await Tenant.updateOne({ _id: tenantId, 'infra.status': { $nin: ['LEGACY_SHARED', 'READY'] } }, { $set: { 'infra.status': status } });
};

/**
 * Emails every active Super Admin (capacity problems, failed jobs). `eventKey` makes each
 * occurrence one email per admin: a capacity wait is reported once per job, a failure once per
 * failed attempt, however often the job loop runs.
 */
export const notifySuperAdmins = async (template: 'provisioning_failed' | 'capacity_waiting', data: Record<string, string>, jobId: string, eventKey: string, tenantId?: Types.ObjectId) => {
  const admins = await User.find({ isSuperAdmin: true, status: 'active' }).select('email').lean();
  for (const { email } of admins) {
    await EmailService.send({
      template,
      to: email,
      data: { ...data, link: `${env.SUPERADMIN_CLIENT_URL.replace(/\/+$/, '')}/provisioning` },
      related: { type: 'ProvisioningJob', id: jobId },
      tenantId: tenantId ?? null,
      dedupeKey: `${template}:${jobId}:${eventKey}:${email}`,
    });
  }
};

/** Gives back a project slot. Only a FULL organization becomes ACTIVE again; a DISABLED one stays disabled. */
/**
 * Gives back the project slot ONE job reserved (step 1), at most once: the job is marked
 * (slotReleasedAt) and the organization's count goes down in the SAME transaction. A retried,
 * interrupted or concurrent cleanup/deletion finds the mark and changes nothing.
 */
export const releaseJobSlot = async (jobId: Types.ObjectId): Promise<boolean> =>
  withTransaction(async (session) => {
    const job = await ProvisioningJob.findOneAndUpdate({ _id: jobId, organizationId: { $ne: null }, slotReleasedAt: null }, { $set: { slotReleasedAt: new Date() } }, { session, returnDocument: 'before' }).lean();
    if (!job?.organizationId) return false;
    await AtlasOrganization.updateOne({ _id: job.organizationId, projectCount: { $gt: 0 } }, { $inc: { projectCount: -1 } }, { session });
    const org = await AtlasOrganization.findById(job.organizationId).select('status projectCount projectSoftLimit').session(session).lean();
    if (org?.status === 'FULL' && org.projectCount < org.projectSoftLimit) await AtlasOrganization.updateOne({ _id: org._id, status: 'FULL' }, { $set: { status: 'ACTIVE' } }, { session });
    return true;
  });

/**
 * Stops this client's active provisioning jobs that no worker is running right now (the client may
 * no longer be provisioned): each is first taken with a lease, so a worker can't start it meanwhile,
 * then saved as FAILED_NEEDS_REVIEW / TENANT_NOT_ELIGIBLE (status changes only through save()).
 * Returns true when none is left running (a job a worker is running stops itself before its next
 * step, see runJob.ts).
 */
export const stopIdleJobs = async (tenantId: Types.ObjectId, owner: string): Promise<boolean> => {
  for (;;) {
    const now = new Date();
    const job = await ProvisioningJob.findOneAndUpdate(
      { tenantId, status: { $in: ['PENDING', 'PROVISIONING', 'WAITING_CAPACITY'] }, $or: [{ 'lease.expiresAt': null }, { 'lease.expiresAt': { $lte: now } }] },
      { $set: { 'lease.owner': owner, 'lease.expiresAt': new Date(now.getTime() + 60_000) } },
      { returnDocument: 'after' }
    );
    if (!job) break;
    job.status = 'FAILED_NEEDS_REVIEW';
    job.errorCode = 'TENANT_NOT_ELIGIBLE';
    job.nextRetryAt = null;
    job.lease = { owner: null, expiresAt: null };
    await job.save();
  }
  return !(await ProvisioningJob.exists({ tenantId, status: { $in: ['PENDING', 'PROVISIONING', 'WAITING_CAPACITY'] } }));
};

/** Gives back every slot this client's jobs still hold (normally one). */
export const releaseTenantSlots = async (tenantId: Types.ObjectId): Promise<number> => {
  const jobs = await ProvisioningJob.find({ tenantId, organizationId: { $ne: null }, slotReleasedAt: null }).select('_id').lean();
  let released = 0;
  for (const { _id } of jobs) if (await releaseJobSlot(_id)) released++;
  return released;
};

/** Opens a connection to the client's own database as its own user, runs `fn`, then closes it. */
export const withTenantConnection = async <T>(tenantId: string, fn: (conn: mongoose.Connection) => Promise<T>): Promise<T> => {
  const names = provisioningNames(tenantId);
  const cluster = await AtlasCluster.findOne({ tenantId, environment: env.APP_ENV }).select('connectionUri').lean();
  const password = await CredentialService.reveal({ ownerId: tenantId, purpose: 'tenant-db-password' });
  if (!cluster?.connectionUri || !password) throw new ProvisioningError('TENANT_DB_NOT_CONFIGURED', false);
  let conn: mongoose.Connection | undefined;
  try {
    conn = await mongoose
      .createConnection(buildTenantUri(cluster.connectionUri, names.databaseUser, password), {
        dbName: names.databaseName,
        authSource: 'admin',
        maxPoolSize: 2,
        serverSelectionTimeoutMS: 8000,
        connectTimeoutMS: 8000,
      })
      .asPromise();
  } catch (error) {
    await conn?.close().catch(() => undefined);
    // Usual cause right after CONFIGURE_NETWORK: Atlas needs a minute to apply the IP rule. Retried.
    console.warn(`Provisioning could not reach the tenant database yet: ${describeError(error)}`);
    throw new ProvisioningError('TENANT_DB_UNREACHABLE', true);
  }
  try {
    return await fn(conn);
  } finally {
    await conn.close().catch(() => undefined);
  }
};

/** Wakes the worker (set by server.ts and tests) so new work starts without waiting for the next poll. */
let nudge: () => void = () => undefined;
export const setProvisioningNudge = (fn: () => void): void => {
  nudge = fn;
};
export const nudgeWorker = (): void => nudge();
