/**
 * Policy credits for the client app: the company's pool and its agents' allocations, with the
 * agents' names (the numbers themselves are changed only by platform/extractions/policyCredits.service.ts).
 *
 * Listed agents: every agent login of this company (active or deactivated), plus a removed one who
 * still holds an allocation, so the company can take those credits back. Agents created in the
 * Agent Master without a login can't upload, so they get credits once their login exists.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { Tenant } from '../../platform/tenants/tenant.model.js';
import { Membership, agentIdOf } from '../../platform/memberships/membership.model.js';
import { User } from '../../platform/users/user.model.js';
import * as PolicyCredits from '../../platform/extractions/policyCredits.service.js';
import { loadAgents } from '../agents/agent.directory.js';

export type AgentCreditRow = PolicyCredits.AgentCredits & {
  membershipId: string;
  agentId: string;
  name: string;
  email: string | null;
  agentCode: string | null;
  status: 'active' | 'inactive' | 'removed';
};

export const overview = async (tenantId: Types.ObjectId) => {
  const [tenant, entries, removed] = await Promise.all([
    Tenant.findById(tenantId).select('entitlements').lean(),
    loadAgents(),
    Membership.find({ tenantId, role: 'agent', status: { $in: ['disabled', 'invited'] }, 'policyCredits.allocated': { $gt: 0 } }).lean(),
  ]);
  if (!tenant) throw ApiError.notFound('Company not found.');
  const users = new Map((await User.find({ _id: { $in: removed.map((m) => m.userId) } }).select('name email').lean()).map((u) => [u._id.toString(), u]));
  const agents: AgentCreditRow[] = [
    ...entries
      .filter((e) => e.membership)
      .map((e) => ({
        membershipId: e.membership!._id.toString(),
        agentId: e.id.toString(),
        name: e.name,
        email: e.user?.email ?? null,
        agentCode: e.profile?.agentCode ?? null,
        status: e.status,
        ...PolicyCredits.agentView(e.membership!),
      })),
    ...removed.map((m) => ({
      membershipId: m._id.toString(),
      agentId: agentIdOf(m).toString(),
      name: users.get(m.userId.toString())?.name ?? 'Former agent',
      email: users.get(m.userId.toString())?.email ?? null,
      agentCode: null,
      status: 'removed' as const,
      ...PolicyCredits.agentView(m),
    })),
  ];
  return { company: PolicyCredits.companyView(tenant), agents };
};

export const allocate = async (tenantId: Types.ObjectId, membershipId: string, allocated: number, actorId: Types.ObjectId) =>
  PolicyCredits.allocate({ tenantId, membershipId: new Types.ObjectId(membershipId), allocated, actorId });
