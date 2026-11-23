/**
 * Zod schemas for team management: inviting a member (email, role and, for Staff, what they may
 * do; never a password), changing a role (Admin, Staff or Agent) and setting permissions, either
 * as the full selected list (`permissions`) or as grants and denials on top of the role.
 */
import { z } from 'zod';
import { ASSIGNABLE_ROLES } from '../../platform/memberships/roles.js';
import { PERMISSIONS } from '../../platform/memberships/permissions.js';

const permissionList = z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length);

export const inviteMemberSchema = z
  .object({
    email: z.string().trim().toLowerCase().email('Enter a valid email address').max(120),
    role: z.enum(ASSIGNABLE_ROLES),
    permissions: permissionList.optional(),
  })
  .strict()
  .refine((v) => !v.permissions || v.role === 'staff', { message: 'Permissions can be chosen for Staff only', path: ['permissions'] });

export const changeRoleSchema = z.object({
  role: z.enum(ASSIGNABLE_ROLES),
});

export const updatePermissionsSchema = z.object({
  permissions: permissionList.optional(),
  grants: permissionList.default([]),
  denials: permissionList.default([]),
});

export type InviteMemberInput = z.infer<typeof inviteMemberSchema>;
