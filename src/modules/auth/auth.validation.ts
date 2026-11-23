/**
 * Zod schemas for the auth endpoints: login, registration (start, verify email/phone, resend,
 * complete, pincode), select/switch tenant, refresh, profile update and password change.
 */
import { z } from 'zod';
import { indianMobile } from '../../core/validation/fields.js';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

export const loginSchema = z.object({
  email: z.string().email('Please enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

/** Company registration (7-day trial). The server re-checks everything (GST, pincode, duplicates). */
export const registerStartSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(100),
    email: z.string().trim().email('Please provide a valid email address').max(200),
    password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    companyName: z.string().trim().min(2, 'Company name must be at least 2 characters').max(150),
    phone: indianMobile,
    gstNumber: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^$|^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Enter a valid 15-character GSTIN')
      .optional(),
    address: z
      .object({
        line1: z.string().trim().min(3, 'Enter the company address').max(200),
        line2: z.string().trim().max(200).optional(),
        pincode: z.string().trim().regex(/^[1-9][0-9]{5}$/, 'Enter a valid 6-digit pincode'),
        city: z.string().trim().min(2, 'Enter the city').max(100),
        state: z.string().trim().min(2, 'Enter the state').max(100),
        country: z.string().trim().min(2).max(100).optional(),
      })
      .strict(),
  })
  .strict();

const registrationToken = z.string().min(20).max(200);
export const registrationTokenSchema = z.object({ registrationToken }).strict();
export const verifyEmailSchema = z.object({ token: z.string().min(20).max(200) }).strict();
export const verifyPhoneSchema = z.object({ registrationToken, otp: z.string().regex(/^[0-9]{6}$/, 'Enter the 6-digit code') }).strict();
export const resendSchema = z.object({ registrationToken, channel: z.enum(['email', 'sms']) }).strict();
export const pincodeParams = z.object({ pincode: z.string().regex(/^[1-9][0-9]{5}$/, 'Enter a valid 6-digit pincode') });

export const selectTenantSchema = z.object({
  selectionToken: z.string().min(1, 'Selection token is required'),
  tenantId: objectId,
});

export const switchTenantSchema = z.object({
  tenantId: objectId,
});

/** The refresh token itself comes only from the httpOnly cookie; the body may name the tab's tenant. */
export const refreshSchema = z
  .object({
    tenantId: objectId.optional(),
  })
  .strict();

const token = z.string().min(20, 'Invalid link').max(200, 'Invalid link');

export const invitationTokenSchema = z.object({ token });

export const acceptInvitationSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('existing'), token, email: z.string().email(), password: z.string().min(1, 'Password is required') }),
  z.object({
    mode: z.literal('new'),
    token,
    name: z.string().min(2, 'Name must be at least 2 characters').max(100),
    password: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password must be at most 128 characters'),
    phone: indianMobile.or(z.literal('')).optional(),
  }),
]);

export const forgotPasswordSchema = z.object({ email: z.string().email('Please enter a valid email address') });

export const resetPasswordSchema = z.object({
  token,
  newPassword: z.string().min(8, 'New password must be at least 8 characters').max(128, 'New password must be at most 128 characters'),
});

export const updateProfileSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  phone: indianMobile.or(z.literal('')).optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters').max(128, 'New password must be at most 128 characters'),
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterStartInput = z.infer<typeof registerStartSchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
