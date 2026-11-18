/**
 * Tenant middleware for every /app route (and the tenant parts of /auth).
 *
 * tenantContext(options):
 * 1. authenticate('tenant'): verified Bearer token, active session, active user.
 * 2. Tab binding: the X-Tenant-Id header (the organization this browser tab shows) must equal the
 *    token's tenant. A mismatch is 409 TENANT_MISMATCH. A missing header is 428 TENANT_HEADER_REQUIRED
 *    (TENANT_HEADER_MODE=require) or allowed and logged (warn, temporary rollout only). The header
 *    never chooses the tenant; the token + membership do.
 * 3. Loads the tenant and the ACTIVE membership for the token's tid (never from body/query).
 * 4. Company-wide access check from the client's lifecycle state (tenantLifecycle.ts), for EVERY
 *    user of the company and every request, so an access token issued before the trial ended is
 *    refused too: trial over -> 402 TRIAL_EXPIRED, suspended -> 403 ACCOUNT_SUSPENDED, closed ->
 *    403 ACCOUNT_CLOSED, not ready -> 503 WORKSPACE_PREPARING / WORKSPACE_PROVISIONING_FAILED.
 *    Only allowNotReady (/me) lets a company that is still being prepared through, so the app can
 *    show the "being prepared" screen; blocked companies never get through.
 * 5. Data location: READY -> the tenant's own database (tenantConnections); LEGACY_SHARED ->
 *    the shared platform collections. A tenant document written before the
 *    registry existed (no `infra` at all) is explicitly marked LEGACY_SHARED (audited), so existing
 *    clients keep working; a missing value is never treated as READY.
 * 6. Runs the request with { tenantId, userId, models, permissions } in context, plus agentId for
 *    an agent (their policy scope, policies/policyAccess.ts).
 * 7. Usage tracking: a request of a company that may use Insuraa counts as that user's (and the
 *    company's) latest activity (tenantActivity.service.ts, throttled, never awaited), except
 *    background polling (isBackgroundRequest) and the /me check (allowNotReady).
 * requireRole(min) and requirePermission(p) check the CURRENT membership only.
 */
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { ApiError } from '../http/apiError.js';
import { RequestContext, runWithContext } from '../context/requestContext.js';
import { Tenant, ITenant } from '../../modules/platform/tenants/tenant.model.js';
import { ACCESS_STATES, assertAccess } from '../../modules/platform/tenants/tenantLifecycle.js';
import { currentState } from '../../modules/platform/tenants/tenantLifecycle.service.js';
import { Membership, agentIdOf } from '../../modules/platform/memberships/membership.model.js';
import { hasRoleAtLeast, TenantRoleType } from '../../modules/platform/memberships/roles.js';
import { effectivePermissions, Permission } from '../../modules/platform/memberships/permissions.js';
import * as AuditService from '../../modules/platform/audit/audit.service.js';
import * as TenantActivityService from '../../modules/platform/tenants/tenantActivity.service.js';
import { authenticate, AuthenticateOptions } from './authenticate.middleware.js';
import { tenantConnections } from '../db/tenantConnections.js';
import { legacyModels, TenantModels } from '../db/tenantModels.js';

interface TenantContextOptions extends AuthenticateOptions {
  /** /me only: let a company whose workspace is still being prepared through (never a blocked one). */
  allowNotReady?: boolean;
}

export const TENANT_HEADER = 'x-tenant-id';

/** Explicitly marks a pre-registry tenant (no infra at all) as LEGACY_SHARED. */
const backfillLegacy = async (tenant: ITenant): Promise<ITenant> => {
  const infra = { environment: env.APP_ENV, status: 'LEGACY_SHARED', organizationId: null, projectId: null, clusterId: null, databaseName: null, databaseUser: null, credentialId: null, lastJobId: null, readyAt: null };
  const updated = await Tenant.findOneAndUpdate({ _id: tenant._id, infra: { $exists: false } }, { $set: { infra } }, { returnDocument: 'after' }).lean();
  if (updated) {
    await AuditService.record({
      actor: { kind: 'system', id: 'tenant-context' },
      action: 'tenant.infra.legacy_backfilled',
      resourceType: 'Tenant',
      resourceId: tenant._id.toString(),
    }).catch(() => undefined);
    return updated as ITenant;
  }
  return (await Tenant.findById(tenant._id).lean()) as ITenant;
};

/** The business models of a tenant whose workspace is ready (also used by the public customer portal). */
export const resolveModels = async (tenant: ITenant): Promise<TenantModels> => {
  switch (tenant.infra?.status) {
    case 'READY':
      return tenantConnections.getTenantModels(tenant);
    case 'LEGACY_SHARED':
      return legacyModels();
    case 'FAILED_NEEDS_REVIEW':
      throw ApiError.serviceUnavailable('Your workspace could not be prepared. Our team has been notified.', 'WORKSPACE_PROVISIONING_FAILED');
    default:
      throw ApiError.serviceUnavailable('Your workspace is still being prepared. This usually takes a few minutes.', 'WORKSPACE_PREPARING');
  }
};

/**
 * Requests the app sends on its own while the user waits, which say nothing new about usage:
 * the AI extraction status poll (GET /app/policy-extractions/:id, every few seconds while a PDF is read).
 */
const BACKGROUND_GETS = [/\/v1\/app\/policy-extractions\/[^/]+\/?$/];
export const isBackgroundRequest = (req: Request): boolean => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = req.originalUrl.split('?')[0];
  return BACKGROUND_GETS.some((rx) => rx.test(path));
};

const checkTabBinding = (req: Request, tid: string) => {
  const header = req.get(TENANT_HEADER);
  if (header === undefined || header === '') {
    if (env.TENANT_HEADER_MODE === 'require') throw new ApiError(428, 'Reload the page to continue.', undefined, 'TENANT_HEADER_REQUIRED');
    console.warn(`⚠️ Request without ${TENANT_HEADER} allowed (TENANT_HEADER_MODE=warn): ${req.method} ${req.baseUrl}${req.path}`);
    return;
  }
  if (header !== tid) {
    throw ApiError.conflict('This tab is showing a different organization. Reload the page before saving.', 'TENANT_MISMATCH');
  }
};

const loadTenant = (options: TenantContextOptions): RequestHandler => {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const { sub, tid } = req.auth ?? {};
      if (!sub || !tid || !Types.ObjectId.isValid(tid)) throw ApiError.forbidden('No workspace selected.', 'NO_TENANT');
      checkTabBinding(req, tid);

      const [found, membership] = await Promise.all([Tenant.findById(tid).lean(), Membership.findOne({ userId: sub, tenantId: tid }).lean()]);
      if (!found) throw ApiError.forbidden('Workspace not found.', 'NO_TENANT');
      if (!membership || membership.status !== 'active') throw ApiError.forbidden('You no longer have access to this workspace.', 'NOT_A_MEMBER');
      const tenant = found.infra ? (found as ITenant) : await backfillLegacy(found as ITenant);

      const state = currentState(tenant);
      assertAccess(state, { allowNotReady: options.allowNotReady, supportContact: env.SUPPORT_CONTACT });

      const permissions = effectivePermissions(membership.role, membership.permissionGrants, membership.permissionDenials);
      const models = ACCESS_STATES.includes(state) ? await resolveModels(tenant) : undefined;

      req.tenant = tenant;
      req.membership = membership;
      req.permissions = permissions;
      if (models && !options.allowNotReady && !isBackgroundRequest(req)) void TenantActivityService.touch(tenant._id, membership._id);

      const userId = new Types.ObjectId(sub);
      if (membership.role !== 'agent') {
        runWithContext({ tenantId: tenant._id, userId, models, permissions }, () => next());
        return;
      }
      // Agents: their agent id, plus the sub-agents reporting to them (policies.team).
      const agentId = agentIdOf(membership);
      const ctx: RequestContext = { tenantId: tenant._id, userId, models, permissions, agentId, agentIds: [agentId] };
      runWithContext(ctx, () => {
        if (!models || !permissions.includes('policies.team')) return next();
        models.StaffProfile.find({ parentAgentId: agentId })
          .select('userId')
          .lean()
          .then((rows) => {
            ctx.agentIds = [agentId, ...rows.map((r) => r.userId)];
            next();
          }, next);
      });
    } catch (error) {
      next(error);
    }
  };
};

/** Use on every /app route: authenticate with a tenant token + load tenant context. */
export const tenantContext = (options: TenantContextOptions = {}): RequestHandler[] => [
  authenticate('tenant', { allowPasswordChange: options.allowPasswordChange }),
  loadTenant(options),
];

/** Role check inside the current tenant, e.g. requireRole('admin') lets owner and admin through. */
export const requireRole = (min: TenantRoleType): RequestHandler => {
  return (req, _res, next) => {
    const role = req.membership?.role;
    if (!role || !hasRoleAtLeast(role, min)) {
      return next(ApiError.forbidden(`This action needs the '${min}' role or higher.`, 'ROLE_REQUIRED'));
    }
    next();
  };
};

/** Permission check inside the current tenant (role defaults + this membership's overrides). */
export const requirePermission = (permission: Permission): RequestHandler => {
  return (req, _res, next) => {
    if (!req.permissions?.includes(permission)) {
      return next(ApiError.forbidden(`You don't have permission to do this (${permission}).`, 'PERMISSION_REQUIRED'));
    }
    next();
  };
};
