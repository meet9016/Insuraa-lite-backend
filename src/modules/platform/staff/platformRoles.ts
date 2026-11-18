/**
 * Roles of Insuraa's own staff (platform users who are not super admins).
 *
 * A staff member signs in to the Super Admin panel (platform token) but the platform guard lets
 * them reach only the CRM routes (/api/v1/platform/crm), and the CRM service limits every read and
 * write to the clients assigned to them. Everything else under /api/v1/platform stays Super Admin
 * only (requireSuperAdmin in authenticate.middleware.ts). Staff never belong to a client company.
 *
 * sales_executive: their assigned clients (company, subscription, activity), notes and follow-ups.
 * Never: Super Admin settings, other staff, client deletion, plans, payments or subscriptions.
 */
export const PLATFORM_STAFF_ROLES = ['sales_executive'] as const;
export type PlatformStaffRole = (typeof PLATFORM_STAFF_ROLES)[number];

/** A platform user who may use the CRM: a super admin or an active staff role. */
export const isPlatformStaff = (user: { isSuperAdmin?: boolean; platformRole?: string | null }): boolean => !user.isSuperAdmin && !!user.platformRole;

/** Accounts that can never join or own a client company (super admins and Insuraa staff). */
export const isPlatformAccount = (user: { isSuperAdmin?: boolean; platformRole?: string | null } | null | undefined): boolean => !!user && (!!user.isSuperAdmin || !!user.platformRole);
