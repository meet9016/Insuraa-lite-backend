/**
 * Agent Master: the current tenant's agents and sub-agents (agent.directory.ts explains agent ids).
 *
 * - Create Sub-Agent makes an Agent Master record straight away (name, mobile, email, pincode,
 *   code, parent agent, joining date). Policies can be assigned to it at once, e.g. while
 *   reviewing a PDF. A login is optional: "Send login invitation" emails them a normal invitation
 *   (agent role); when they accept, their login is linked to the record and they see the
 *   policies already assigned to it. No password is ever chosen or seen by an admin.
 * - Agents who join through the Team page are listed too (their user id is their agent id).
 * - Hierarchy: a sub-agent reports to one parent agent (parentAgentId). One level only: the parent
 *   must be an active agent of this company who reports to nobody, an agent never reports to
 *   themselves, and an agent with sub-agents can't report to another agent. A parent agent sees
 *   their sub-agents' policies (policies.team, see policyAccess.ts); the company admin sees all.
 * - Deactivating: with a login, the membership is suspended (no access to this company, seat given
 *   back); without one, the record is marked inactive and pending invitations are revoked. Inactive
 *   agents can't be given policies. Activating a login takes a seat again (plan user limit).
 * - Delete: only a record without a login, policies, commission records or sub-agents (anything
 *   else is deactivated instead, so the history stays).
 * - Agent codes are unique in the organization.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { parseMobile } from '../../../core/validation/contact.js';
import { Membership } from '../../platform/memberships/membership.model.js';
import { Invitation } from '../../platform/invitations/invitation.model.js';
import { NOT_AGENCY_ONLY, agentAmountExpr, agentPaidExpr } from '../commissions/commission.ledger.js';
import * as InvitationService from '../../platform/invitations/invitation.service.js';
import { Inviter } from '../../platform/invitations/invitation.service.js';
import * as TenantService from '../../platform/tenants/tenant.service.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { assertObjectId, currentAgentId, policyScope } from '../policies/policyAccess.js';
import { followUpCounts, indiaToday } from '../followups/followUp.service.js';
import { AgentEntry, findAgentEntry, loadAgents } from './agent.directory.js';
import { AgentProfileInput, CreateAgentInput, ListAgentsQuery } from './agent.validation.js';

const audit = (actorId: Types.ObjectId, action: string, agentId: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({
    actor: { kind: 'user', id: actorId.toString() },
    action: `tenant.agent.${action}`,
    resourceType: 'StaffProfile',
    resourceId: agentId.toString(),
    metadata: { tenantId: getTenantId()?.toString(), ...metadata },
  });

const duplicateCode = (error: unknown) => {
  if ((error as { code?: number }).code === 11000) return ApiError.conflict('Another agent or member already uses this agent code.', 'DUPLICATE');
  return error;
};

/**
 * Email and mobile must belong to one agent only (their record's details or their login's), so
 * invitations, PDF matching and searches can't mix two agents up. selfId: the agent being edited.
 */
const assertUniqueContact = async (input: { contactEmail?: string; workPhone?: string; agentCode?: string }, selfId: Types.ObjectId | null) => {
  const email = input.contactEmail?.trim().toLowerCase();
  const phone = input.workPhone ? parseMobile(input.workPhone)?.digits ?? null : null;
  const code = input.agentCode?.trim();
  if (code) {
    // Checked here, not only by the unique index: a company database may not have the index yet,
    // and codes are compared ignoring case ("ag-001" = "AG-001", stored upper-case).
    const taken = await tenantModels()
      .StaffProfile.findOne({ agentCode: { $regex: `^${escapeRegex(code)}$`, $options: 'i' }, ...(selfId ? { userId: { $ne: selfId } } : {}) })
      .select('userId firstName lastName')
      .lean();
    if (taken) {
      const owner = (await findAgentEntry(taken.userId))?.name ?? ([taken.firstName, taken.lastName].filter(Boolean).join(' ') || 'Another member');
      throw ApiError.conflict(`Agent code ${code.toUpperCase()} is already used by ${owner}. Each agent needs their own code.`, 'DUPLICATE');
    }
  }
  if (!email && !phone) return;
  const others = (await loadAgents()).filter((a) => !selfId || !a.id.equals(selfId));
  if (email) {
    const taken = others.find((a) => [a.user?.email, a.profile?.contactEmail].some((v) => v?.trim().toLowerCase() === email));
    if (taken) throw ApiError.conflict(`${taken.name} already uses this email. Each agent needs their own email.`, 'DUPLICATE_EMAIL');
  }
  if (phone) {
    const taken = others.find((a) => [a.user?.phone, a.profile?.workPhone].some((v) => v && parseMobile(v)?.digits === phone));
    if (taken) throw ApiError.conflict(`${taken.name} already uses this mobile number. Each agent needs their own number.`, 'DUPLICATE_MOBILE');
  }
};

type Stats = { policies: number; activePolicies: number; premiumPaise: number; commission: Record<string, { count: number; payoutPaise: number }> };
const NO_STATS: Stats = { policies: 0, activePolicies: 0, premiumPaise: 0, commission: {} };

/** Policies (count, premium) and commission (by status) per agent. */
const figures = async (ids: Types.ObjectId[]) => {
  const { Policy, Commission } = tenantModels();
  const [policies, commissions] = await Promise.all([
    Policy.aggregate<{ _id: Types.ObjectId; count: number; premium: number; active: number }>([
      { $match: { agentId: { $in: ids } } },
      { $group: { _id: '$agentId', count: { $sum: 1 }, premium: { $sum: '$premiumPaise' }, active: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'Active'] }, { $gte: ['$endDate', new Date()] }] }, 1, 0] } } } },
    ]),
    Commission.aggregate<{ _id: { agentId: Types.ObjectId; status: string }; payout: number; paid: number; count: number }>([
      { $match: { agentId: { $in: ids }, status: { $ne: 'Cancelled' }, ...NOT_AGENCY_ONLY } },
      { $group: { _id: { agentId: '$agentId', status: '$status' }, payout: { $sum: agentAmountExpr }, paid: { $sum: agentPaidExpr }, count: { $sum: 1 } } },
    ]),
  ]);
  const out = new Map<string, Stats>();
  const entry = (id: string) => out.get(id) ?? out.set(id, { policies: 0, activePolicies: 0, premiumPaise: 0, commission: {} }).get(id)!;
  for (const p of policies) Object.assign(entry(p._id.toString()), { policies: p.count, activePolicies: p.active, premiumPaise: p.premium });
  for (const c of commissions) {
    // What was paid through recorded payouts counts as Paid, the rest stays due.
    const figures = entry(c._id.agentId.toString()).commission;
    const before = figures[c._id.status];
    figures[c._id.status] = { count: (before?.count ?? 0) + c.count, payoutPaise: (before?.payoutPaise ?? 0) + c.payout - c.paid };
    if (c.paid) figures.Paid = { count: figures.Paid?.count ?? 0, payoutPaise: (figures.Paid?.payoutPaise ?? 0) + c.paid };
  }
  return out;
};

/** Agent ids with a pending (not expired) login invitation. */
const pendingInvites = async (ids: Types.ObjectId[]) => {
  const rows = await Invitation.find({ tenantId: getTenantId()!, status: 'PENDING', expiresAt: { $gt: new Date() }, agentRef: { $in: ids } }).select('agentRef email').lean();
  return new Map(rows.map((r) => [String(r.agentRef), r.email]));
};

const shape = (e: AgentEntry, all: AgentEntry[], stats?: Stats, invited?: string) => {
  const parentId = e.profile?.parentAgentId ?? null;
  const parent = parentId ? all.find((a) => a.id.equals(parentId)) : null;
  return {
    userId: e.id.toString(),
    membershipId: e.membership?._id.toString() ?? null,
    name: e.name,
    email: e.user?.email ?? e.profile?.contactEmail ?? null,
    loginEmail: e.user?.email ?? null,
    /** active: has a login; invited: a login invitation is pending; none: record only. */
    login: e.membership ? 'active' : invited ? 'invited' : 'none',
    invitedEmail: invited ?? null,
    status: e.status,
    accountStatus: e.user?.status ?? null,
    lastLoginAt: e.user?.lastLoginAt ?? null,
    joinedAt: e.membership?.joinedAt ?? e.profile?.joiningDate ?? null,
    profile: e.profile,
    parent: parentId ? { userId: parentId.toString(), name: parent?.name ?? 'Former agent' } : null,
    subAgentCount: all.filter((a) => a.profile?.parentAgentId?.equals(e.id)).length,
    stats: stats ?? NO_STATS,
  };
};

export const list = async (q: ListAgentsQuery) => {
  const all = await loadAgents();
  let rows = all;
  if (q.status !== 'all') rows = rows.filter((e) => e.status === q.status);
  if (q.kind === 'main') rows = rows.filter((e) => !e.profile?.parentAgentId);
  if (q.kind === 'sub') rows = rows.filter((e) => !!e.profile?.parentAgentId);
  if (q.parentId) rows = rows.filter((e) => e.profile?.parentAgentId?.toString() === q.parentId);
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    const digits = q.search.replace(/\D/g, '');
    rows = rows.filter(({ name, user, profile }) =>
      [name, user?.email, user?.phone, profile?.contactEmail, profile?.agentCode, profile?.workPhone, profile?.pincode].some((v) => v && rx.test(v)) ||
      (digits.length >= 4 && [user?.phone, profile?.workPhone].some((v) => v && v.replace(/\D/g, '').includes(digits)))
    );
  }
  const ids = rows.map((e) => e.id);
  const [stats, invites] = await Promise.all([figures(ids), pendingInvites(ids)]);
  return rows.map((e) => shape(e, all, stats.get(e.id.toString()), invites.get(e.id.toString())));
};

/** Active agents to choose from when assigning a policy (with whom they report to). */
export const options = async () => {
  const all = await loadAgents();
  return all
    .filter((e) => e.status === 'active')
    .map((e) => {
      const parent = e.profile?.parentAgentId ? all.find((a) => a.id.equals(e.profile!.parentAgentId!)) : null;
      return { _id: e.id.toString(), name: e.name, agentCode: e.profile?.agentCode ?? null, mobile: e.profile?.workPhone ?? e.user?.phone ?? null, parentName: parent?.name ?? null };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
};

const findAgent = async (agentId: string) => {
  assertObjectId(agentId, 'agent');
  const e = await findAgentEntry(new Types.ObjectId(agentId));
  if (!e) throw ApiError.notFound('Agent not found');
  return e;
};

/** One agent with their business: totals, by product, policies added per month (last 6), commission, sub-agents. */
export const get = async (agentId: string) => {
  const e = await findAgent(agentId);
  const { Policy } = tenantModels();
  const all = await loadAgents();
  const subs = all.filter((a) => a.profile?.parentAgentId?.equals(e.id));
  const [stats, invites, byProduct, monthly, recent] = await Promise.all([
    figures([e.id, ...subs.map((s) => s.id)]),
    pendingInvites([e.id]),
    Policy.aggregate<{ _id: string; count: number; premium: number }>([{ $match: { agentId: e.id } }, { $group: { _id: '$type', count: { $sum: 1 }, premium: { $sum: '$premiumPaise' } } }, { $sort: { count: -1 } }]),
    Policy.aggregate<{ _id: string; count: number; premium: number }>([
      { $match: { agentId: e.id, createdAt: { $gte: new Date(Date.now() - 183 * 86_400_000) } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: 'Asia/Kolkata' } }, count: { $sum: 1 }, premium: { $sum: '$premiumPaise' } } },
      { $sort: { _id: 1 } },
    ]),
    Policy.find({ agentId: e.id }).select('policyNumber type insurer premiumPaise endDate status').sort({ createdAt: -1 }).limit(10).lean(),
  ]);
  return {
    ...shape(e, all, stats.get(e.id.toString()), invites.get(e.id.toString())),
    phone: e.profile?.workPhone ?? e.user?.phone ?? null,
    byProduct: byProduct.map((b) => ({ type: b._id, count: b.count, premiumPaise: b.premium })),
    monthly: monthly.map((b) => ({ month: b._id, count: b.count, premiumPaise: b.premium })),
    recentPolicies: recent,
    subAgents: subs.map((s) => ({ userId: s.id.toString(), name: s.name, status: s.status, agentCode: s.profile?.agentCode ?? null, stats: stats.get(s.id.toString()) ?? NO_STATS })),
  };
};

/** Checks the parent for an agent (selfId: the agent being edited, null when creating). */
const checkParent = async (selfId: Types.ObjectId | null, parentId?: string | null) => {
  if (!parentId) return null;
  assertObjectId(parentId, 'parent agent');
  const pid = new Types.ObjectId(parentId);
  if (selfId?.equals(pid)) throw ApiError.badRequest('An agent cannot report to themselves.', 'INVALID_PARENT');
  const parent = await findAgentEntry(pid);
  if (!parent) throw ApiError.badRequest('Parent agent not found in this organization.', 'AGENT_NOT_FOUND');
  if (parent.status !== 'active') throw ApiError.badRequest('The parent agent is inactive.', 'AGENT_INACTIVE');
  if (parent.profile?.parentAgentId) throw ApiError.badRequest(`${parent.name} is a sub-agent; choose a main agent (sub-agents can't have their own sub-agents).`, 'INVALID_PARENT');
  if (selfId && (await tenantModels().StaffProfile.exists({ parentAgentId: selfId }))) {
    throw ApiError.badRequest('This agent has sub-agents, so they can’t report to another agent.', 'INVALID_PARENT');
  }
  return pid;
};

const profileValues = (input: AgentProfileInput) => {
  const values: Record<string, unknown> = { ...input };
  delete values.parentAgentId;
  if (input.joiningDate !== undefined) values.joiningDate = input.joiningDate ? new Date(input.joiningDate) : null;
  if (input.agentCode === '') delete values.agentCode;
  if (input.contactEmail === '') values.contactEmail = undefined;
  return values;
};

/** Create Sub-Agent: an Agent Master record, optionally with a login invitation. */
export const create = async (input: CreateAgentInput, inviter: Inviter) => {
  const { sendInvite, parentAgentId, ...rest } = input;
  if (sendInvite && !rest.contactEmail) throw ApiError.badRequest('Enter the email address to send the login invitation to.', 'EMAIL_REQUIRED');
  await assertUniqueContact(rest, null);
  const parent = await checkParent(null, parentAgentId);
  const id = new Types.ObjectId();
  try {
    await tenantModels().StaffProfile.create({ userId: id, ...profileValues(rest), isAgent: true, agentStatus: 'active', parentAgentId: parent, createdBy: inviter.userId, updatedBy: inviter.userId });
  } catch (error) {
    throw duplicateCode(error);
  }
  await audit(inviter.userId, 'created', id, { parentAgentId: parent?.toString() ?? null });
  if (sendInvite) await InvitationService.create(getTenantId()!, inviter, { email: rest.contactEmail!, role: 'agent', agentRef: id });
  return get(id.toString());
};

/** Emails a login invitation for an agent who has no login yet. */
export const invite = async (agentId: string, email: string | undefined, inviter: Inviter) => {
  const e = await findAgent(agentId);
  if (e.membership) throw ApiError.badRequest('This agent already has a login.', 'ALREADY_MEMBER');
  if (e.status !== 'active') throw ApiError.badRequest('Activate this agent before sending a login invitation.', 'AGENT_INACTIVE');
  const to = (email || e.profile?.contactEmail || '').trim().toLowerCase();
  if (!to) throw ApiError.badRequest('Enter the email address to send the login invitation to.', 'EMAIL_REQUIRED');
  await assertUniqueContact({ contactEmail: to }, e.id);
  if (!e.profile?.contactEmail) await tenantModels().StaffProfile.updateOne({ userId: e.id }, { $set: { contactEmail: to, updatedBy: inviter.userId } });
  const invitation = await InvitationService.create(getTenantId()!, inviter, { email: to, role: 'agent', agentRef: e.id });
  await audit(inviter.userId, 'login_invited', e.id, { invitationId: invitation.id });
  return get(agentId);
};

export const updateProfile = async (agentId: string, input: AgentProfileInput, actorId: Types.ObjectId) => {
  const e = await findAgent(agentId);
  const { StaffProfile } = tenantModels();
  await assertUniqueContact(input, e.id);
  const values = profileValues(input);
  if (input.parentAgentId !== undefined) values.parentAgentId = await checkParent(e.id, input.parentAgentId);
  values.updatedBy = actorId;
  try {
    const existing = await StaffProfile.findOne({ userId: e.id });
    if (existing) {
      existing.set(values);
      if (input.agentCode === '') existing.set('agentCode', undefined);
      if (input.contactEmail === '') existing.set('contactEmail', undefined);
      await existing.save();
    } else {
      await StaffProfile.create({ userId: e.id, isAgent: true, ...values });
    }
  } catch (error) {
    throw duplicateCode(error);
  }
  if (input.parentAgentId !== undefined) await audit(actorId, 'parent_changed', e.id, { from: e.profile?.parentAgentId?.toString() ?? null, to: values.parentAgentId ? String(values.parentAgentId) : null });
  return get(agentId);
};

const revokeInvites = async (agentId: Types.ObjectId, actorId: Types.ObjectId) => {
  const pending = await Invitation.find({ tenantId: getTenantId()!, status: 'PENDING', agentRef: agentId }).select('_id').lean();
  for (const inv of pending) await InvitationService.revoke(getTenantId()!, inv._id.toString(), { userId: actorId, actorKind: 'user' }).catch(() => undefined);
};

/** Activate / deactivate the agent in THIS company only. */
export const setStatus = async (agentId: string, status: 'active' | 'inactive', actorId: Types.ObjectId) => {
  const e = await findAgent(agentId);
  const tenantId = getTenantId()!;
  if (!e.membership) {
    if (e.status === status) return get(agentId);
    await tenantModels().StaffProfile.updateOne({ userId: e.id }, { $set: { agentStatus: status, updatedBy: actorId } });
    if (status === 'inactive') await revokeInvites(e.id, actorId);
    await audit(actorId, status === 'active' ? 'activated' : 'deactivated', e.id);
    return get(agentId);
  }
  const m = e.membership;
  if (m.userId.equals(actorId)) throw ApiError.badRequest('You cannot change your own status.');
  const to = status === 'active' ? 'active' : 'suspended';
  if (m.status === to) return get(agentId);
  if (to === 'active') await TenantService.consumeQuota(tenantId, 'users');
  const updated = await Membership.updateOne({ _id: m._id, status: m.status }, { $set: { status: to } });
  if (updated.modifiedCount !== 1) {
    if (to === 'active') await TenantService.releaseQuota(tenantId, 'users');
    throw ApiError.conflict('This agent was changed by someone else. Reload and try again.');
  }
  if (to === 'suspended') await TenantService.releaseQuota(tenantId, 'users');
  await AuditService.record({
    actor: { kind: 'user', id: actorId.toString() },
    action: to === 'active' ? 'tenant.agent.activated' : 'tenant.agent.deactivated',
    resourceType: 'Membership',
    resourceId: m._id.toString(),
    metadata: { tenantId: tenantId.toString(), from: m.status, to },
  });
  return get(agentId);
};

/** Deletes an Agent Master record that was never used (no login, policies, commissions or sub-agents). */
export const remove = async (agentId: string, actorId: Types.ObjectId) => {
  const e = await findAgent(agentId);
  if (e.membership) throw ApiError.conflict('This agent has a login. Deactivate them instead.', 'AGENT_HAS_LOGIN');
  const { Policy, Commission, StaffProfile } = tenantModels();
  const [policies, commissions, subs] = await Promise.all([Policy.countDocuments({ agentId: e.id }), Commission.countDocuments({ agentId: e.id }), StaffProfile.countDocuments({ parentAgentId: e.id })]);
  if (policies || commissions) throw ApiError.conflict(`This agent has ${policies} polic${policies === 1 ? 'y' : 'ies'} and ${commissions} commission record(s). Reassign them, or deactivate the agent instead.`, 'AGENT_HAS_RECORDS');
  if (subs) throw ApiError.conflict('This agent has sub-agents. Move them to another agent first.', 'AGENT_HAS_SUB_AGENTS');
  await revokeInvites(e.id, actorId);
  await StaffProfile.deleteOne({ userId: e.id });
  await audit(actorId, 'deleted', e.id, { name: e.name });
};

export interface AgentDashboard {
  policies: { total: number; active: number; renewalsDue30: number; premiumPaise: number; mine: number; team: number };
  followUps: { today: number; upcoming: number; overdue: number };
  commission: { pendingPaise: number; approvedPaise: number; paidPaise: number };
  subAgents: number;
}

/** The signed-in agent's own figures (their policies and their sub-agents', their own commission). */
export const myDashboard = async (): Promise<AgentDashboard> => {
  const agentId = currentAgentId();
  if (!agentId) throw ApiError.forbidden('This dashboard is for agents.', 'AGENT_ONLY');
  const { Policy, Commission, StaffProfile } = tenantModels();
  const scope = policyScope();
  const now = new Date();
  const today = indiaToday(now).start;
  const in30 = new Date(today.getTime() + 31 * 86_400_000);
  const live: Record<string, unknown> = { status: 'Active', endDate: { $gte: today } };
  const [total, active, renewals, premium, mine, followUps, commission, subAgents] = await Promise.all([
    Policy.countDocuments(scope),
    Policy.countDocuments({ ...scope, ...live }),
    Policy.countDocuments({ ...scope, status: 'Active', endDate: { $gte: today, $lt: in30 } }),
    Policy.aggregate<{ p: number }>([{ $match: scope }, { $group: { _id: null, p: { $sum: '$premiumPaise' } } }]),
    Policy.countDocuments({ agentId }),
    followUpCounts(),
    Commission.aggregate<{ _id: string; payout: number; paid: number }>([{ $match: { agentId, status: { $ne: 'Cancelled' }, ...NOT_AGENCY_ONLY } }, { $group: { _id: '$status', payout: { $sum: agentAmountExpr }, paid: { $sum: agentPaidExpr } } }]),
    StaffProfile.countDocuments({ parentAgentId: agentId }),
  ]);
  const paidThroughPayouts = commission.reduce((n, c) => n + c.paid, 0);
  const byStatus = new Map(commission.map((c) => [c._id, c.payout - c.paid]));
  byStatus.set('Paid', (byStatus.get('Paid') ?? 0) + paidThroughPayouts);
  return {
    policies: { total, active, renewalsDue30: renewals, premiumPaise: premium[0]?.p ?? 0, mine, team: total - mine },
    followUps,
    commission: { pendingPaise: byStatus.get('Pending') ?? 0, approvedPaise: byStatus.get('Approved') ?? 0, paidPaise: byStatus.get('Paid') ?? 0 },
    subAgents,
  };
};
