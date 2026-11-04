/**
 * The current company's agents, wherever their details live.
 *
 * An agent is known by an AGENT ID (what policy.agentId, commission.agentId and the request
 * context use):
 *   - an agent who joined through a team invitation: their user id (membership, role 'agent');
 *   - an Agent Master record (StaffProfile isAgent, created before any login): the record's own id
 *     (StaffProfile.userId). Once they accept a login invitation their membership carries it as
 *     agentRef, so the id never changes.
 * Status: with a login, the membership (active / suspended); without one, StaffProfile.agentStatus.
 *
 * agentRefs() resolves ids found on records to names and codes. Only people who are (or were)
 * agents or members of the CURRENT company are resolved, so ids of anyone else show as null; no
 * login email or other account data leaks.
 */
import { Types } from 'mongoose';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { IMembership, Membership, agentIdOf } from '../../platform/memberships/membership.model.js';
import { IUser, User } from '../../platform/users/user.model.js';
import { IStaffProfile } from '../staff/staffProfile.model.js';

export interface AgentRef {
  _id: Types.ObjectId;
  name: string;
  agentCode: string | null;
  active: boolean;
}

export interface AgentEntry {
  id: Types.ObjectId;
  membership: IMembership | null;
  user: Pick<IUser, '_id' | 'name' | 'email' | 'phone' | 'status' | 'lastLoginAt'> | null;
  profile: IStaffProfile | null;
  name: string;
  status: 'active' | 'inactive';
}

export const profileName = (p?: Pick<IStaffProfile, 'firstName' | 'lastName'> | null) => [p?.firstName, p?.lastName].filter(Boolean).join(' ').trim();

/**
 * Agents of this company: login agents (active or suspended memberships) and Agent Master records
 * without a login. ids: only these agent ids.
 */
export const loadAgents = async (ids?: Types.ObjectId[]): Promise<AgentEntry[]> => {
  const tenantId = getTenantId();
  if (!tenantId) return [];
  const idFilter = ids ? { $or: [{ userId: { $in: ids } }, { agentRef: { $in: ids } }] } : {};
  const memberships = await Membership.find({ tenantId, role: 'agent', status: { $in: ['active', 'suspended'] }, ...idFilter }).sort({ createdAt: 1 }).lean();
  const memberAgentIds = memberships.map(agentIdOf);
  const { StaffProfile } = tenantModels();
  const [users, profiles] = await Promise.all([
    User.find({ _id: { $in: memberships.map((m) => m.userId) } }).select('name email phone status lastLoginAt').lean(),
    StaffProfile.find(ids ? { userId: { $in: [...ids, ...memberAgentIds] } } : { $or: [{ isAgent: true }, { userId: { $in: memberAgentIds } }] }).sort({ createdAt: 1 }).lean(),
  ]);
  const userById = new Map(users.map((u) => [u._id.toString(), u]));
  const profileById = new Map(profiles.map((p) => [p.userId.toString(), p as IStaffProfile]));
  const out: AgentEntry[] = memberships.map((m) => {
    const id = agentIdOf(m);
    const user = userById.get(m.userId.toString()) ?? null;
    const profile = profileById.get(id.toString()) ?? null;
    return { id, membership: m as IMembership, user, profile, name: profileName(profile) || user?.name || 'Agent', status: m.status === 'active' ? 'active' : 'inactive' };
  });
  const linked = new Set(memberAgentIds.map(String));
  // Records without a login. One whose login was removed (membership disabled) is not listed here.
  const disabled = ids ? new Set<string>() : new Set((await Membership.find({ tenantId, agentRef: { $ne: null }, status: { $in: ['disabled', 'invited'] } }).select('agentRef').lean()).map((m) => String(m.agentRef)));
  for (const p of profiles) {
    if (!p.isAgent || linked.has(p.userId.toString()) || disabled.has(p.userId.toString())) continue;
    out.push({ id: p.userId, membership: null, user: null, profile: p as IStaffProfile, name: profileName(p) || 'Agent', status: p.agentStatus === 'inactive' ? 'inactive' : 'active' });
  }
  return out;
};

/** One agent of this company by agent id, or null. */
export const findAgentEntry = async (agentId: Types.ObjectId): Promise<AgentEntry | null> => (await loadAgents([agentId]))[0] ?? null;

export const agentRefs = async (ids: (Types.ObjectId | null | undefined)[]): Promise<Map<string, AgentRef>> => {
  const tenantId = getTenantId();
  const unique = [...new Set(ids.filter((i): i is Types.ObjectId => !!i).map((i) => i.toString()))].map((i) => new Types.ObjectId(i));
  if (!tenantId || unique.length === 0) return new Map();
  const entries = await loadAgents(unique);
  const out = new Map<string, AgentRef>(
    entries.map((e) => [e.id.toString(), { _id: e.id, name: e.name, agentCode: e.profile?.agentCode ?? null, active: e.status === 'active' }])
  );
  // Former agents / other members (removed, or not agents any more): name only, never active.
  const missing = unique.filter((i) => !out.has(i.toString()));
  if (missing.length) {
    const members = await Membership.find({ tenantId, $or: [{ userId: { $in: missing } }, { agentRef: { $in: missing } }] }).select('userId agentRef').lean();
    const [users, profiles] = await Promise.all([
      User.find({ _id: { $in: members.map((m) => m.userId) } }).select('name').lean(),
      tenantModels().StaffProfile.find({ userId: { $in: missing } }).select('userId agentCode firstName lastName').lean(),
    ]);
    const userName = new Map(users.map((u) => [u._id.toString(), u.name]));
    for (const m of members) {
      const id = agentIdOf(m).toString();
      if (!out.has(id)) out.set(id, { _id: agentIdOf(m), name: userName.get(m.userId.toString()) ?? 'Former member', agentCode: null, active: false });
    }
    for (const p of profiles) {
      const id = p.userId.toString();
      const name = profileName(p);
      if (!out.has(id) || (name && out.get(id)!.name === 'Former member')) out.set(id, { _id: p.userId, name: name || out.get(id)?.name || 'Former member', agentCode: p.agentCode ?? null, active: false });
    }
  }
  return out;
};
