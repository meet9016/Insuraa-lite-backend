/**
 * Which policies the current member may see: the one place the agent rule is applied.
 *
 * An agent (membership role 'agent'; tenantContext puts their agent id in the context as agentId)
 * sees ONLY the policies assigned to them (policy.agentId), plus those of the sub-agents reporting
 * to them when they hold policies.team (context agentIds). Everyone else sees every policy of
 * the company (their permissions decide what they may do). The company itself is already
 * enforced by the tenant models (tenantScope.plugin.ts), so an id from another company is never found.
 *
 * Every policy-related read goes through these helpers: the policy list, details, documents,
 * export, dashboard summary, and the follow-up and commission modules. A policy outside the
 * scope is reported as "not found", the same as an id that does not exist, so ids can't be probed.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';

/**
 * Fail closed for customer app requests: these helpers answer "not limited" for any context without
 * an agent, which is right for staff but would expose the whole agency to a customer. Customer code
 * must use its own owner-filtered queries (modules/customer); reaching here from it is a bug.
 * customerAccess.ts goes through scopeAgentIds / currentAgentId, so it is covered too.
 */
const assertStaffContext = () => {
  if (getContext()?.customer) throw new Error('Staff access helpers cannot be used in a customer app request.');
};

/** The agent the current request is limited to, or null (not an agent). */
export const currentAgentId = (): Types.ObjectId | null => {
  assertStaffContext();
  return getContext()?.agentId ?? null;
};

/** The agent ids whose policies the current agent may see (null: not an agent). */
export const scopeAgentIds = (): Types.ObjectId[] | null => {
  assertStaffContext();
  const ctx = getContext();
  if (!ctx?.agentId) return null;
  return ctx.agentIds?.length ? ctx.agentIds : [ctx.agentId];
};

/** Filter to add to every policy query: {} for staff, { agentId } for an agent (and their sub-agents). */
export const policyScope = (): Record<string, unknown> => {
  const ids = scopeAgentIds();
  if (!ids) return {};
  return ids.length === 1 ? { agentId: ids[0] } : { agentId: { $in: ids } };
};

/** Throws 400 for a malformed id. */
export const assertObjectId = (id: string, what = 'policy') => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest(`Invalid ${what} id.`);
};

/** One policy the current member may see (lean), or 404. */
export const findAccessiblePolicy = async (id: string, select?: string) => {
  assertObjectId(id);
  const query = tenantModels().Policy.findOne({ _id: new Types.ObjectId(id), ...policyScope() });
  if (select) query.select(select);
  const policy = await query.lean();
  if (!policy) throw ApiError.notFound('Policy not found');
  return policy;
};

/** Ids of the policies an agent may see; null when the member is not limited (not an agent). */
export const accessiblePolicyIds = async (): Promise<Types.ObjectId[] | null> => {
  if (!currentAgentId()) return null;
  return tenantModels().Policy.distinct('_id', policyScope());
};
