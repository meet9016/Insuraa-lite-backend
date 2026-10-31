/**
 * Super Admin views and actions for infrastructure: provisioning jobs (list, detail, retry,
 * review, cleanup through ProvisioningService), registered Atlas organizations (register with an
 * encrypted secret, enable/disable, soft limit) and capacity warnings. Only the organization in
 * ATLAS_ORG_ID is used for provisioning (`usedForProvisioning`); others are listed for reference.
 * Responses contain registry metadata only: never connection strings, database passwords,
 * service-account secrets or encryption keys.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { Tenant } from '../tenants/tenant.model.js';
import { provisioningBlockReason } from '../tenants/tenantLifecycle.js';
import { currentState } from '../tenants/tenantLifecycle.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AtlasOrganization, IAtlasOrganization } from './atlasOrganization.model.js';
import { AtlasProject } from './atlasProject.model.js';
import { AtlasCluster } from './atlasCluster.model.js';
import { ProvisioningJob, IProvisioningJob } from './provisioningJob.model.js';
import { AtlasRegistryService } from './atlasRegistry.service.js';
import { CLEANUP_STEPS, PROVISIONING_STEPS } from './atlasRegistry.shared.js';

const CAPACITY_WARNING_SLOTS = 20;

export const publicJob = (job: IProvisioningJob, tenantName?: string | null) => ({
  id: job._id.toString(),
  tenantId: job.tenantId.toString(),
  tenantName: tenantName ?? null,
  type: job.type,
  status: job.status,
  currentStep: job.currentStep ?? null,
  stepNumber: job.currentStep ? PROVISIONING_STEPS.indexOf(job.currentStep) + 1 : 0,
  totalSteps: PROVISIONING_STEPS.length,
  attempts: job.attempts,
  maxAttempts: job.maxAttempts,
  errorCode: job.errorCode ?? null,
  atlasError: job.atlasError?.code || job.atlasError?.status ? { status: job.atlasError.status ?? null, code: job.atlasError.code ?? null, operation: job.atlasError.operation ?? null } : null,
  nextRetryAt: job.nextRetryAt ?? null,
  startedAt: job.startedAt ?? null,
  completedAt: job.completedAt ?? null,
  createdAt: job.createdAt,
  updatedAt: job.updatedAt,
  leased: Boolean(job.lease?.expiresAt && job.lease.expiresAt.getTime() > Date.now()),
  cleanup: {
    status: job.cleanup?.status ?? 'NONE',
    step: job.cleanup?.step ?? null,
    stepNumber: job.cleanup?.step ? CLEANUP_STEPS.indexOf(job.cleanup.step) + 1 : 0,
    totalSteps: CLEANUP_STEPS.length,
    attempts: job.cleanup?.attempts ?? 0,
    errorCode: job.cleanup?.errorCode ?? null,
    requestedAt: job.cleanup?.requestedAt ?? null,
    nextAttemptAt: job.cleanup?.nextAttemptAt ?? null,
    completedAt: job.cleanup?.completedAt ?? null,
  },
});

export const publicOrganization = (o: IAtlasOrganization) => ({
  id: o._id.toString(),
  atlasOrgId: o.atlasOrgId,
  name: o.name,
  environment: o.environment,
  status: o.status,
  projectCount: o.projectCount,
  projectSoftLimit: o.projectSoftLimit,
  remainingSlots: Math.max(0, o.projectSoftLimit - o.projectCount),
  serviceAccountClientId: o.serviceAccountClientId ?? null,
  hasServiceAccountSecret: Boolean(o.credentialId),
  usedForProvisioning: o.atlasOrgId === env.ATLAS_ORG_ID && o.environment === env.APP_ENV,
  createdAt: o.createdAt,
});

export class AtlasAdminService {
  static async listJobs(q: { status?: string; page: number; limit: number; search?: string }) {
    const filter: Record<string, unknown> = { environment: env.APP_ENV };
    if (q.status) filter.status = q.status;
    if (q.search) {
      const ids = (await Tenant.find({ name: new RegExp(escapeRegex(q.search.trim()), 'i') }).select('_id').limit(200).lean()).map((t) => t._id);
      filter.tenantId = { $in: ids };
    }
    const [jobs, total, counts] = await Promise.all([
      ProvisioningJob.find(filter).sort({ updatedAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
      ProvisioningJob.countDocuments(filter),
      ProvisioningJob.aggregate<{ _id: string; n: number }>([{ $match: { environment: env.APP_ENV } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const names = new Map((await Tenant.find({ _id: { $in: jobs.map((j) => j.tenantId) } }).select('name').lean()).map((t) => [t._id.toString(), t.name]));
    return {
      jobs: jobs.map((j) => publicJob(j as IProvisioningJob, names.get(j.tenantId.toString()))),
      counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
      total,
      page: q.page,
      limit: q.limit,
      totalPages: Math.ceil(total / q.limit),
    };
  }

  /** Infrastructure summary for one tenant (Super Admin client detail). */
  static async tenantInfrastructure(tenantId: Types.ObjectId) {
    const tenant = await Tenant.findById(tenantId).select('name infra lifecycle status trial').lean();
    if (!tenant) throw ApiError.notFound('Client not found.');
    const [jobs, project, cluster] = await Promise.all([
      ProvisioningJob.find({ tenantId }).sort({ createdAt: -1 }).limit(10).lean(),
      AtlasProject.findOne({ tenantId }).lean(),
      AtlasCluster.findOne({ tenantId }).lean(),
    ]);
    const organization = project ? await AtlasOrganization.findById(project.organizationId).lean() : null;
    const infra = tenant.infra;
    return {
      workspaceStatus: infra?.status ?? 'LEGACY_SHARED',
      // Whether the client's lifecycle allows provisioning now (the backend checks it again on every request).
      provisioning: { allowed: !provisioningBlockReason(currentState(tenant)), reason: provisioningBlockReason(currentState(tenant)) },
      readyAt: infra?.readyAt ?? null,
      databaseName: infra?.databaseName ?? null,
      databaseUser: infra?.databaseUser ?? null,
      hasDatabaseCredential: Boolean(infra?.credentialId),
      migration: infra?.migration ?? null,
      organization: organization ? { id: organization._id.toString(), atlasOrgId: organization.atlasOrgId, name: organization.name } : null,
      project: project ? { id: project._id.toString(), atlasProjectId: project.atlasProjectId ?? null, name: project.name, status: project.status } : null,
      cluster: cluster
        ? { id: cluster._id.toString(), name: cluster.name, tier: cluster.tier, provider: cluster.backingProvider, region: cluster.region, stateName: cluster.stateName, connectionStatus: cluster.connectionStatus, mongoVersion: cluster.mongoVersion ?? null }
        : null,
      jobs: jobs.map((j) => publicJob(j as IProvisioningJob, tenant.name)),
    };
  }

  static async listOrganizations() {
    const orgs = await AtlasOrganization.find({ environment: env.APP_ENV }).sort({ createdAt: 1 }).lean();
    const list = orgs.map((o) => publicOrganization(o as IAtlasOrganization));
    // Provisioning uses ONLY the configured organization (ATLAS_ORG_ID); no fallback.
    const configured = list.find((o) => o.usedForProvisioning) ?? null;
    const usable = configured && configured.status === 'ACTIVE' && configured.hasServiceAccountSecret ? configured : null;
    const remaining = usable?.remainingSlots ?? 0;
    const warnings: string[] = [];
    if (!env.ATLAS_ORG_ID) warnings.push('ATLAS_ORG_ID is not configured: provisioning jobs will fail until it is set.');
    else if (!configured) warnings.push('The configured Atlas organization (ATLAS_ORG_ID) is not registered yet: it is registered when the provisioning worker starts.');
    else if (configured.status === 'DISABLED') warnings.push('The configured Atlas organization is disabled: provisioning jobs will fail until it is enabled.');
    else if (!configured.hasServiceAccountSecret) warnings.push('The configured Atlas organization has no stored service-account secret.');
    else if (remaining < CAPACITY_WARNING_SLOTS) warnings.push(`Only ${remaining} project slot(s) left in the configured organization.`);
    const others = list.filter((o) => !o.usedForProvisioning).length;
    if (others > 0) warnings.push(`${others} other registered organization(s) are listed for reference only and are never used for provisioning.`);
    const waiting = await ProvisioningJob.countDocuments({ environment: env.APP_ENV, status: 'WAITING_CAPACITY' });
    if (waiting > 0) warnings.push(`${waiting} client(s) are waiting for capacity.`);
    return { organizations: list, capacity: { remainingSlots: remaining, waitingJobs: waiting }, warnings, provisioningMode: env.PROVISIONING_MODE };
  }

  static async registerOrganization(input: { atlasOrgId: string; name: string; serviceAccountClientId: string; serviceAccountSecret: string; projectSoftLimit?: number }, actorId: string) {
    const org = await AtlasRegistryService.registerOrganization(input, { kind: 'user', id: actorId });
    return publicOrganization(org);
  }

  static async updateOrganization(id: string, input: { status?: 'ACTIVE' | 'DISABLED'; projectSoftLimit?: number }, actorId: string) {
    if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid organization id.');
    const org = await AtlasOrganization.findOne({ _id: id, environment: env.APP_ENV });
    if (!org) throw ApiError.notFound('Organization not found.');
    if (input.projectSoftLimit !== undefined) org.projectSoftLimit = input.projectSoftLimit;
    if (input.status) org.status = input.status;
    if (org.status === 'FULL' && org.projectCount < org.projectSoftLimit) org.status = 'ACTIVE';
    await org.save();
    await AuditService.record({ actor: { kind: 'user', id: actorId }, action: 'atlas.organization.updated', resourceType: 'AtlasOrganization', resourceId: id, metadata: { status: org.status, projectSoftLimit: org.projectSoftLimit } });
    return publicOrganization(org.toObject() as IAtlasOrganization);
  }
}
