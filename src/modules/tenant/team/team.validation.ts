/**
 * Zod schemas for team management: inviting a member (email + role only; never a password),
 * changing a role (owner cannot be assigned) and setting permission overrides.
 */
import { z } from 'zod';
import { TENANT_ROLES } from '../../platform/memberships/roles.js';
import { PERMISSIONS } from '../../platform/memberships/permissions.js';

const assignableRoles = TENANT_ROLES.filter((r) => r !== 'owner') as ['admin', 'manager', 'staff', 'agent', 'viewer'];

export const inviteMemberSchema = z
  .object({
    email: z.string().email(),
    role: z.enum(assignableRoles),
  })
  .strict();

export const changeRoleSchema = z.object({
  role: z.enum(assignableRoles),
});

export const updatePermissionsSchema = z.object({
  grants: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length).default([]),
  denials: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length).default([]),
});

export type InviteMemberInput = z.infer<typeof inviteMemberSchema>;
