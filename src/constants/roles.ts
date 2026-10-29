export const UserRole = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ADMIN: 'ADMIN',
  AGENT: 'AGENT',
  STAFF: 'STAFF',
} as const;

export type UserRoleType = (typeof UserRole)[keyof typeof UserRole];
