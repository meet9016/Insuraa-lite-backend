/**
 * Request schemas for the customer app authentication and account endpoints (/api/v1/customer/auth,
 * /api/v1/customer/me). All objects are strict: unknown keys (e.g. a tenantId or customerId) are
 * refused, so ownership can never be steered from the request.
 */
import { z } from 'zod';
import { objectId } from '../../core/validation/common.js';
import { CUSTOMER_LANGUAGES } from '../platform/customerAccounts/customerAccount.model.js';

const COMMON_PASSWORDS = new Set(['password1', 'password123', 'passw0rd', '12345678a', 'qwerty123', 'abc12345', 'insuraa123', 'welcome1', 'india123', 'admin123']);

export const passwordSchema = z
  .string()
  .min(8, 'Use at least 8 characters')
  .max(72, 'Use at most 72 characters')
  .regex(/[A-Za-z]/, 'Use at least one letter')
  .regex(/\d/, 'Use at least one number')
  .refine((p) => !COMMON_PASSWORDS.has(p.toLowerCase()), 'This password is too common');

const otp = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');
const language = z.enum(CUSTOMER_LANGUAGES);
const identifier = z.string().trim().min(3).max(254);

export const deviceSchema = z
  .object({
    platform: z.enum(['android', 'ios', 'web', 'other']),
    appVersion: z.string().regex(/^[\w.+-]{1,20}$/, 'Invalid version'),
    deviceName: z.string().trim().max(60).optional(),
  })
  .strict();

const ref = {
  token: z.string().min(20).max(200).optional(),
  code: z.string().min(10).max(20).optional(),
};
const exactlyOneRef = (v: { token?: string; code?: string }) => (v.token ? 1 : 0) + (v.code ? 1 : 0) === 1;
const refMessage = { message: 'Send the invitation link token or the invitation code', path: ['token'] };

export const invitationRefSchema = z.object(ref).strict().refine(exactlyOneRef, refMessage);

export const acceptInvitationSchema = z
  .object({ ...ref, otp, password: passwordSchema, name: z.string().trim().min(2).max(100), language: language.default('en'), device: deviceSchema.optional() })
  .strict()
  .refine(exactlyOneRef, refMessage);

export const linkInvitationSchema = z.object({ ...ref, otp }).strict().refine(exactlyOneRef, refMessage);

export const loginSchema = z.object({ identifier, password: z.string().min(1).max(200), device: deviceSchema.optional() }).strict();

export const refreshSchema = z.object({ refreshToken: z.string().min(20).max(300), linkId: objectId.optional() }).strict();

export const switchSchema = z.object({ linkId: objectId }).strict();

export const sessionParams = z.object({ sessionId: objectId });

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1).max(200), newPassword: passwordSchema })
  .strict()
  .refine((v) => v.currentPassword !== v.newPassword, { message: 'Choose a password different from the current one', path: ['newPassword'] });

export const forgotPasswordSchema = z.object({ identifier }).strict();
export const verifyResetOtpSchema = z.object({ identifier, otp }).strict();
export const resetPasswordSchema = z.object({ resetToken: z.string().min(20).max(200), newPassword: passwordSchema }).strict();

export const updateMeSchema = z
  .object({ name: z.string().trim().min(2).max(100).optional(), preferredLanguage: language.optional() })
  .strict()
  .refine((v) => v.name !== undefined || v.preferredLanguage !== undefined, { message: 'Nothing to update' });

export type AcceptInvitationInput = z.infer<typeof acceptInvitationSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type DeviceInput = z.infer<typeof deviceSchema>;
