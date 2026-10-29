export const UserRole = {
  ADMIN: 'ADMIN',
  AGENT: 'AGENT',
  STAFF: 'STAFF',
} as const;

export type UserRoleType = (typeof UserRole)[keyof typeof UserRole];

