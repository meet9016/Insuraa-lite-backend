/**
 * Permission catalogue for one organization (tenant).
 *
 * - PERMISSIONS: stable identifiers checked on the server by requirePermission().
 * - ROLE_PERMISSIONS: defaults per role (owner > admin > manager > staff > viewer). The defaults
 *   keep the behaviour of the earlier requireRole() checks (e.g. staff create/update customers,
 *   manager deletes, admin manages the team).
 * - effectivePermissions(): role defaults + the membership's explicit grants, minus its explicit
 *   denials. Unknown identifiers are ignored, and the catalogue holds no platform (Super Admin)
 *   permissions, so an override can never grant platform access.
 * Permissions belong to one membership, so a user's rights in one organization never apply in another.
 *
 * Agents: their permissions can never go beyond AGENT_GRANTABLE (grants outside it are ignored),
 * because everything else (customers, claims, team, ...) would show other agents' business. What
 * they can read is also limited to their own policies on the server (policies/policyAccess.ts).
 * policies.team (agents only, on by default): an agent also sees the policies of the sub-agents
 * who report to them (and their follow-ups); commission records stay each agent's own.
 * Phase 3: agents manage their own customer portfolio and families (customers.read / create /
 * update, familyGroups.read / manage), limited on the server to the customers and families they own
 * (or their sub-agents own) and the customers of the policies they can see (customers/customerAccess.ts).
 * Policy upload: agents hold policies.create so they can upload policy PDFs from their portal; each
 * upload uses one of the policy credits their company allocated to them (0 until it does;
 * policyCredits.service.ts), and they can only save a policy from their own upload (never by hand),
 * which is then assigned to them (policy.service.ts create()).
 * They never assign policies, manage agents or their own credits, billing or settings.
 */
import { TenantRoleType } from './roles.js';

export const PERMISSIONS = [
  'customers.read',
  'customers.create',
  'customers.update',
  'customers.delete',
  // Insuraa Customer app: invite a customer, see / revoke their app access (customers they can see).
  'customers.appInvite',
  // Insuraa Customer app: ask customers for documents, open documents shared with you, handle customer
  // requests (profile / family changes, claim assistance). Agents: only customers they can see.
  'documents.request',
  'documents.sharedRead',
  'customerRequests.read',
  'customerRequests.manage',
  'policies.read',
  'policies.create',
  'policies.update',
  'policies.delete',
  'policies.assign',
  'policies.team',
  'agents.read',
  'agents.manage',
  'followups.read',
  'followups.manage',
  'familyGroups.read',
  'familyGroups.manage',
  'commissions.read',
  'commissions.manage',
  'commissions.approve',
  'claims.read',
  'claims.create',
  'claims.update',
  'claims.decide',
  'staff.read',
  'staff.update',
  'team.read',
  'team.invite',
  'team.manage',
  'billing.read',
  'billing.manage',
  'settings.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const VIEWER: Permission[] = ['customers.read', 'policies.read', 'claims.read', 'staff.read', 'team.read', 'followups.read', 'familyGroups.read'];
const STAFF: Permission[] = [...VIEWER, 'customers.create', 'customers.update', 'customers.appInvite', 'documents.request', 'documents.sharedRead', 'customerRequests.read', 'customerRequests.manage', 'policies.create', 'policies.update', 'claims.create', 'claims.update', 'followups.manage', 'familyGroups.manage'];
const MANAGER: Permission[] = [...STAFF, 'customers.delete', 'policies.delete', 'claims.decide', 'staff.update', 'policies.assign', 'agents.read', 'commissions.read', 'commissions.manage'];
const ADMIN: Permission[] = [...MANAGER, 'team.invite', 'team.manage', 'billing.read', 'settings.manage', 'agents.manage', 'commissions.approve'];
/** Agents: their own (and their sub-agents') policies, customers, families and follow-ups; their own commission records. */
const AGENT: Permission[] = ['policies.read', 'policies.create', 'policies.team', 'customers.read', 'customers.create', 'customers.update', 'customers.appInvite', 'documents.request', 'documents.sharedRead', 'customerRequests.read', 'customerRequests.manage', 'familyGroups.read', 'familyGroups.manage', 'followups.read', 'followups.manage', 'commissions.read'];
/** The most an agent can ever hold (an admin may also let them correct their own policies). */
export const AGENT_GRANTABLE: readonly Permission[] = [...AGENT, 'policies.update'];

export const ROLE_PERMISSIONS: Record<TenantRoleType, readonly Permission[]> = {
  viewer: VIEWER,
  agent: AGENT,
  staff: STAFF,
  manager: MANAGER,
  admin: ADMIN,
  owner: [...PERMISSIONS],
};

export const isPermission = (value: unknown): value is Permission => typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value);

/** Role defaults + explicit grants - explicit denials, sorted. Unknown values are dropped. */
export const effectivePermissions = (
  role: TenantRoleType,
  grants: readonly string[] = [],
  denials: readonly string[] = []
): Permission[] => {
  const result = new Set<Permission>(ROLE_PERMISSIONS[role] ?? []);
  for (const g of grants) if (isPermission(g)) result.add(g);
  for (const d of denials) if (isPermission(d)) result.delete(d);
  if (role === 'agent') for (const p of result) if (!AGENT_GRANTABLE.includes(p)) result.delete(p);
  return [...result].sort();
};
