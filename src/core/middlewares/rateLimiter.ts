/**
 * Rate limiters (per IP, in memory):
 * - globalRateLimiter: every /api call (RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_REQUESTS)
 * - authRateLimiter: login, registration and workspace selection, stricter, to slow down password
 *   guessing (AUTH_RATE_LIMIT_MAX_REQUESTS per 15 minutes)
 * - registrationStartLimiter: new registrations per IP per hour (REGISTRATION_START_LIMIT_PER_HOUR)
 * - registrationLookupLimiter: registration status and pincode lookups (300 per 15 minutes per IP)
 * Per mobile number / email address limits (any IP) are in registrations/registrationThrottle.model.ts.
 * Limits are per IP, so an office with many staff behind one IP shares them: size accordingly.
 * Responses use HTTP 429 with code RATE_LIMITED.
 */
import rateLimit from 'express-rate-limit';
import { env } from '../../config/env.js';

export const globalRateLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'Too many requests from this IP, please try again in a few minutes.',
  },
});

export const registrationStartLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: env.REGISTRATION_START_LIMIT_PER_HOUR,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many registrations from this network. Please try again in an hour.' },
});

export const registrationLookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests, please try again in a few minutes.' },
});

export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.AUTH_RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'Too many sign-in attempts, please try again after 15 minutes.',
  },
});


/**
 * Customer app sign-in, invitation, OTP and password-reset endpoints (per IP, separate counter from
 * the staff limiter). Per-invitation / per-account limits (OTP attempts, resend cooldown, login
 * lockout) are enforced by the customerAccounts services.
 */
export const customerAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.AUTH_RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many attempts. Please try again after 15 minutes.' },
});
