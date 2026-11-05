/**
 * Which customers and families the current member may see: the one place the agent rule for
 * customers and families is applied (policies: policies/policyAccess.ts).
 *
 * Staff (not agents) see every customer and family of the company.
 * An agent (context agentIds: themselves + their sub-agents with policies.team) sees:
 *   - customers they own (ownerAgentId, created from their portal), and
 *   - the customers of the policies they can see (policyScope);
 *   - families they own (ownerAgentId). Inside a family, only the policies they can see are shown.
 * Anything else is "not found", like an id that does not exist.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { currentAgentId, policyScope, scopeAgentIds } from '../policies/policyAccess.js';

/** Customer ids an agent may see (null: not limited). */
export const accessibleCustomerIds = async (): Promise<Types.ObjectId[] | null> => {
  const agents = scopeAgentIds();
  if (!agents) return null;
  const { Customer, Policy } = tenantModels();
  const [owned, viaPolicies] = await Promise.all([Customer.distinct('_id', { ownerAgentId: { $in: agents } }), Policy.distinct('customerId', policyScope())]);
  const seen = new Set<string>();
  return [...owned, ...viaPolicies].filter((id: Types.ObjectId) => (seen.has(id.toString()) ? false : (seen.add(id.toString()), true)));
};

/** Filter to add to customer queries: {} for staff. */
export const customerScope = async (): Promise<Record<string, unknown>> => {
  const ids = await accessibleCustomerIds();
  return ids ? { _id: { $in: ids } } : {};
};

/** Throws "not found" when the agent may not see this customer. */
export const assertCustomerAccess = async (id: Types.ObjectId | string) => {
  const ids = await accessibleCustomerIds();
  if (ids && !ids.some((x) => x.equals(id))) throw ApiError.notFound('Customer not found');
};

/** Is this customer owned by the current agent (or their sub-agents)? Staff: always true. */
export const ownsCustomer = (c: { ownerAgentId?: Types.ObjectId | null }) => {
  const agents = scopeAgentIds();
  return !agents || (!!c.ownerAgentId && agents.some((a) => a.equals(c.ownerAgentId!)));
};

/** Filter to add to family group queries: {} for staff, { ownerAgentId } for agents. */
export const familyScope = (): Record<string, unknown> => {
  const agents = scopeAgentIds();
  return agents ? { ownerAgentId: { $in: agents } } : {};
};

/** The owner to record on a new customer / family: the agent creating it, else null. */
export const newOwner = () => currentAgentId();
