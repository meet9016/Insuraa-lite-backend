/**
 * Tenant roles and their order (owner > admin > manager > staff > viewer).
 * Used by the membership model, team validation and requireRole().
 */
/** Roles inside ONE tenant. Super admin is not a tenant role (see user.isSuperAdmin). */
export const TenantRole = {
  OWNER: 'owner',
  ADMIN: 'admin',
  MANAGER: 'manager',
  STAFF: 'staff',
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
  viewer: 10,
};

export const hasRoleAtLeast = (role: TenantRoleType, min: TenantRoleType): boolean =>
  ROLE_RANK[role] >= ROLE_RANK[min];
