/**
 * Tenant roles and their order (owner > admin > manager > staff > agent > viewer).
 * Used by the membership model, team validation and requireRole().
 * An agent sells policies for the company and sees ONLY the policies assigned to them (and their
 * follow-ups and commissions); the scope is applied on the server (policies/policyAccess.ts).
 */
/** Roles inside ONE tenant. Super admin is not a tenant role (see user.isSuperAdmin). */
export const TenantRole = {
  OWNER: 'owner',
  ADMIN: 'admin',
  MANAGER: 'manager',
  STAFF: 'staff',
  AGENT: 'agent',
  VIEWER: 'viewer',
} as const;

export type TenantRoleType = (typeof TenantRole)[keyof typeof TenantRole];

export const TENANT_ROLES = Object.values(TenantRole);

/** Higher number = more power. Used by requireRole('admin') style checks. */
export const ROLE_RANK: Record<TenantRoleType, number> = {
  owner: 50,
  admin: 40,
  manager: 30,
  staff: 20,
  agent: 15,
  viewer: 10,
};

export const hasRoleAtLeast = (role: TenantRoleType, min: TenantRoleType): boolean =>
  ROLE_RANK[role] >= ROLE_RANK[min];

/**
 * The three roles people work with: Admin, Staff and Agent. Only these can be given from now on.
 * The owner is the company's Admin account. Older "manager" and "viewer" memberships stay stored
 * with the access they already have, and count as Staff.
 */
export const ASSIGNABLE_ROLES = ['admin', 'staff', 'agent'] as const;
export type RoleGroup = (typeof ASSIGNABLE_ROLES)[number];

export const roleGroup = (role: TenantRoleType): RoleGroup => (role === 'owner' || role === 'admin' ? 'admin' : role === 'agent' ? 'agent' : 'staff');
