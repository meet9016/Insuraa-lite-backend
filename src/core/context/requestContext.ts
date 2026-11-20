/**
 * Per-request context stored in AsyncLocalStorage.
 *
 * tenantContext middleware runs each /app request inside runWithContext({ tenantId, userId });
 * super admin routes, jobs and scripts use runAsPlatform(). tenantScope.plugin.ts reads this
 * context to filter queries, so services never pass tenantId by hand for tenant data.
 * Note: await Mongoose queries inside the context; a query is lazy and runs when awaited.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Types } from 'mongoose';

/**
 * Per-request context, readable anywhere down the call chain (services, Mongoose hooks)
 * without passing it through every function.
 *
 * - tenant requests: { tenantId, userId }
 * - super admin requests and scripts: { platform: true } (may read across tenants)
 */
export interface RequestContext {
  tenantId?: Types.ObjectId;
  userId?: Types.ObjectId;
  platform?: boolean;
  /** Business models bound to this tenant's database (or the shared one for LEGACY_SHARED). */
  models?: import('../db/tenantModels.js').TenantModels;
  /** Effective permissions of the current membership (memberships/permissions.ts). */
  permissions?: readonly string[];
  /** Set when the current member is an agent: their agent id (membership agentRef, else user id). */
  agentId?: Types.ObjectId;
  /** Agents: the agent ids whose policies they may see (themselves + their sub-agents with policies.team). */
  agentIds?: Types.ObjectId[];
  /**
   * Customer app requests (customerContext): the signed-in customer account, the agency's Customer
   * record it is linked to, and the link. Staff access helpers (policyAccess, customerAccess) refuse
   * to run when this is set, so customer code can never inherit a staff "not limited" scope.
   */
  customer?: { accountId: Types.ObjectId; customerId: Types.ObjectId; linkId: Types.ObjectId };
}

const storage = new AsyncLocalStorage<RequestContext>();

export const runWithContext = <T>(ctx: RequestContext, fn: () => T): T => storage.run(ctx, fn);

/** For super admin routes, jobs and scripts that must work across tenants. */
export const runAsPlatform = <T>(fn: () => T): T => storage.run({ platform: true }, fn);

export const getContext = (): RequestContext | undefined => storage.getStore();

export const getTenantId = (): Types.ObjectId | undefined => storage.getStore()?.tenantId;
