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
 */
import { TenantRoleType } from './roles.js';

export const PERMISSIONS = [
  'customers.read',
  'customers.create',
  'customers.update',
  'customers.delete',
  'policies.read',
  'policies.create',
  'policies.update',
  'policies.delete',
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

const VIEWER: Permission[] = ['customers.read', 'policies.read', 'claims.read', 'staff.read', 'team.read'];
const STAFF: Permission[] = [...VIEWER, 'customers.create', 'customers.update', 'policies.create', 'policies.update', 'claims.create', 'claims.update'];
const MANAGER: Permission[] = [...STAFF, 'customers.delete', 'policies.delete', 'claims.decide', 'staff.update'];
const ADMIN: Permission[] = [...MANAGER, 'team.invite', 'team.manage', 'billing.read', 'settings.manage'];

export const ROLE_PERMISSIONS: Record<TenantRoleType, readonly Permission[]> = {
  viewer: VIEWER,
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
  return [...result].sort();
};
