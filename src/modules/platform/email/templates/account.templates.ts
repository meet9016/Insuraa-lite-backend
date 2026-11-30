/**
 * Account and security emails for Insuraa users (agency staff and Super Admins).
 * Patterns: B (verification: centred, white, the action is the visual) and C (security: white,
 * icon-led, a separate "wasn't you?" section). No decorative graphics: clarity first.
 * Links are built by the calling service from configuration, never from request headers.
 */
import { defineTemplates } from './types.js';

const fallback = 'Button not working? Copy this link into your browser:';

export const accountTemplates = defineTemplates({
  email_verification: {
    group: 'account',
    description: 'Company registration: confirm the email address (link valid 24 hours).',
    required: ['organizationName', 'link'],
    sample: { organizationName: 'Shree Insurance Services', link: 'https://app.insuraa.example/register/verify-email?token=SAMPLE' },
    build: (d) => ({
      subject: 'Confirm your email to finish setting up Insuraa',
      preheader: `One click to confirm your email and continue registering ${d('organizationName')}.`,
      audience: 'workspace',
      reason: 'You are receiving this email because this address was used to register a company on Insuraa.',
      hero: {
        surface: 'white',
        tone: 'brand',
        align: 'center',
        icon: 'mail',
        eyebrow: 'Verify your email',
        title: 'Confirm your email address',
        intro: [`You are one step away from creating ${d('organizationName')} on Insuraa. Confirm that this address belongs to you.`],
        cta: { label: 'Confirm email address', url: d('link') },
        note: 'The link works once and expires in 24 hours.',
      },
      sections: [
        {
          blocks: [
            { type: 'notice', tone: 'neutral', icon: 'shield', title: 'Did not sign up?', text: 'Ignore this email. No account is created without this confirmation.' },
            { type: 'linkFallback', label: fallback, url: d('link') },
          ],
        },
      ],
    }),
  },

  registration_notice: {
    group: 'account',
    description: 'Company registration with an address that may not start a trial (no confirmation link).',
    required: ['organizationName', 'reason', 'link'],
    sample: { organizationName: 'Shree Insurance Services', reason: 'a free trial has already been used with it', link: 'https://app.insuraa.example/login' },
    build: (d) => ({
      subject: 'About your Insuraa registration',
      preheader: 'This email address cannot start another free trial. Here is what you can do.',
      audience: 'workspace',
      reason: 'You are receiving this email because this address was used to register a company on Insuraa.',
      hero: {
        surface: 'white',
        tone: 'warning',
        icon: 'alert',
        status: { tone: 'warning', label: 'Free trial not started' },
        title: 'We could not start a new free trial',
        intro: [`Someone, perhaps you, tried to register ${d('organizationName')} on Insuraa with this email address. It cannot start another free trial: ${d('reason')}.`],
        cta: { label: 'Sign in to Insuraa', url: d('link') },
      },
      sections: [
        {
          kicker: '01 / What you can do',
          blocks: [
            {
              type: 'steps',
              items: [
                { icon: 'lock', title: 'If this was you', text: 'Sign in with your existing account, or contact Insuraa to continue on a plan.' },
                { icon: 'shield', title: 'If it was not you', text: 'You do not need to do anything. Nothing was created and your account has not changed.' },
              ],
            },
          ],
        },
      ],
    }),
  },

  password_reset: {
    group: 'account',
    description: 'Forgot password, or a Super Admin sent a reset: one-time link valid 1 hour.',
    required: ['link'],
    sample: { link: 'https://app.insuraa.example/reset-password?token=SAMPLE' },
    build: (d) => ({
      subject: 'Reset your Insuraa password',
      preheader: 'Use this secure link within 1 hour to choose a new password.',
      audience: 'workspace',
      hero: {
        surface: 'white',
        tone: 'brand',
        align: 'center',
        icon: 'key',
        eyebrow: 'Account security',
        title: 'Reset your password',
        intro: ['We received a request to reset the password of your Insuraa account. Choose a new one with the button below.'],
        cta: { label: 'Choose a new password', url: d('link') },
        note: 'The link works once and expires in 1 hour.',
      },
      sections: [
        {
          blocks: [
            { type: 'notice', tone: 'neutral', icon: 'shield', title: 'Did not ask for this?', text: 'Ignore this email. Your password stays the same, and nobody can change it without this link.' },
            { type: 'linkFallback', label: fallback, url: d('link') },
          ],
        },
      ],
    }),
  },

  password_changed: {
    group: 'account',
    description: 'Security notice after a password reset (all devices signed out) or a change while signed in (scope "others": that device stays).',
    required: ['changedAt', 'link'],
    sample: { changedAt: '24 Nov 2026, 3:15 pm IST', link: 'https://app.insuraa.example/login' },
    build: (d, _data, ctx) => ({
      subject: 'Your Insuraa password was changed',
      preheader: d('scope') === 'others' ? 'Your password was just changed and your other devices were signed out.' : 'Your password was just changed and every device was signed out.',
      audience: 'workspace',
      hero: {
        surface: 'white',
        tone: 'success',
        align: 'center',
        icon: 'check',
        status: { tone: 'success', label: 'Password updated' },
        title: 'Your password was changed',
        intro: [`The password of your Insuraa account was just changed. For your safety, ${d('scope') === 'others' ? 'every other device has been signed out.' : 'every device that was signed in has been signed out.'}`],
        blocks: [{ type: 'details', rows: [['Changed', d('changedAt')], ['Signed out', d('scope') === 'others' ? 'All other devices' : 'All devices']] }],
        cta: { label: 'Sign in to Insuraa', url: d('link') },
      },
      sections: [
        {
          tone: 'danger',
          title: 'Was this not you?',
          blocks: [{ type: 'paragraph', text: `Reset your password straight away from the sign-in page and contact ${ctx.contact}. Someone may know your old password.` }],
        },
      ],
    }),
  },
});
