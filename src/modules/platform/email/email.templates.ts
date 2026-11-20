/**
 * Plain-text and HTML bodies for every email Insuraa sends. Pure functions of their data.
 * Links are built from the configured frontend URLs only (CLIENT_URL / SUPERADMIN_CLIENT_URL),
 * never from request headers, so an attacker can't make Insuraa email a link to their own site.
 */
import { CUSTOMER_EMAIL_TEMPLATES, customerCopy } from './customerEmail.templates.js';

export const EMAIL_TEMPLATES = [
  'invitation',
  'invitation_reminder',
  'password_reset',
  'trial_reminder',
  'workspace_ready',
  'provisioning_failed',
  'capacity_waiting',
  'trial_expired',
  'trial_expired_admin',
  'cleanup_eligible',
  'email_verification',
  'registration_notice',
  ...CUSTOMER_EMAIL_TEMPLATES,
] as const;
export type EmailTemplate = (typeof EMAIL_TEMPLATES)[number];

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const page = (paragraphs: string[], link?: { url: string; label: string }): string =>
  [
    '<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937">',
    ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
    link ? `<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a></p>` : '',
    '<p style="color:#6b7280">Insuraa</p></div>',
  ].join('');

export const renderEmail = (template: EmailTemplate, data: Record<string, string | number>): RenderedEmail => {
  const d = (k: string) => String(data[k] ?? '');
  switch (template) {
    // Insuraa Customer app emails, in the customer's language (customerEmail.templates.ts).
    case 'customer_invitation':
    case 'customer_otp':
    case 'customer_password_reset_otp': {
      const c = customerCopy(template, data);
      const link = template === 'customer_invitation' ? { url: d('link'), label: c.linkLabel ?? 'Open' } : undefined;
      const text = link ? `${c.lines.join('\n\n')}\n\n${link.label}: ${link.url}` : c.lines.join('\n\n');
      return { subject: c.subject, text, html: page(c.lines, link) };
    }
    case 'invitation':
    case 'invitation_reminder': {
      const lines = [
        `${d('inviterName')} invited you to join ${d('organizationName')} on Insuraa as ${d('role')}.`,
        `This invitation expires on ${d('expiresOn')}. If you weren't expecting it, you can ignore this email.`,
      ];
      return {
        subject: `${template === 'invitation_reminder' ? 'Reminder: ' : ''}Join ${d('organizationName')} on Insuraa`,
        text: `${lines.join('\n\n')}\n\nOpen the invitation: ${d('link')}`,
        html: page(lines, { url: d('link'), label: 'Open the invitation' }),
      };
    }
    case 'password_reset': {
      const lines = ['Someone asked to reset the password for your Insuraa account.', 'The link works once and expires in 1 hour. If this wasn\'t you, ignore this email.'];
      return { subject: 'Reset your Insuraa password', text: `${lines.join('\n\n')}\n\nReset your password: ${d('link')}`, html: page(lines, { url: d('link'), label: 'Reset your password' }) };
    }
    case 'trial_reminder': {
      const lines = [`Your Insuraa free trial for ${d('organizationName')} ends in ${d('daysLeft')} day(s).`, `When it ends, access for everyone in your company is paused. To continue, contact ${d('contact')}.`];
      return { subject: `Your Insuraa trial ends in ${d('daysLeft')} day(s)`, text: `${lines.join('\n\n')}\n\n${d('link')}`, html: page(lines, { url: d('link'), label: 'Open Insuraa' }) };
    }
    case 'workspace_ready': {
      const lines = [`The workspace for ${d('organizationName')} is ready.`, 'Your free trial starts now.'];
      return { subject: 'Your Insuraa workspace is ready', text: `${lines.join('\n\n')}\n\n${d('link')}`, html: page(lines, { url: d('link'), label: 'Open Insuraa' }) };
    }
    case 'provisioning_failed': {
      const lines = [`Provisioning for ${d('organizationName')} needs review.`, `Step: ${d('step')}. Error code: ${d('errorCode')}.`];
      return { subject: `Provisioning needs review: ${d('organizationName')}`, text: `${lines.join('\n\n')}\n\n${d('link')}`, html: page(lines, { url: d('link'), label: 'Open the Super Admin panel' }) };
    }
    case 'trial_expired': {
      const lines = [
        `The free trial for ${d('organizationName')} has ended, so access to Insuraa is paused for everyone in your company.`,
        `Your data is kept until ${d('retentionEndsOn')}. To continue, contact ${d('contact')}.`,
      ];
      return { subject: 'Your Insuraa trial has ended', text: lines.join('\n\n'), html: page(lines) };
    }
    case 'trial_expired_admin': {
      const lines = [`The trial for ${d('organizationName')} has ended and the company is blocked.`, `Its data is retained until ${d('retentionEndsOn')}. Nothing is deleted without a Super Admin's confirmation.`];
      return { subject: `Trial ended: ${d('organizationName')}`, text: `${lines.join('\n\n')}\n\n${d('link')}`, html: page(lines, { url: d('link'), label: 'Review in the Super Admin panel' }) };
    }
    case 'cleanup_eligible': {
      const lines = [`The retention period for ${d('organizationName')} is over.`, 'The client is now eligible for cleanup. It will only be deleted if a Super Admin reviews and confirms it.'];
      return { subject: `Eligible for cleanup: ${d('organizationName')}`, text: `${lines.join('\n\n')}\n\n${d('link')}`, html: page(lines, { url: d('link'), label: 'Review in the Super Admin panel' }) };
    }
    case 'email_verification': {
      const lines = [`Confirm your email to finish creating ${d('organizationName')} on Insuraa.`, 'The link expires in 24 hours. If you did not sign up, ignore this email.'];
      return { subject: 'Confirm your email for Insuraa', text: `${lines.join('\n\n')}\n\nConfirm your email: ${d('link')}`, html: page(lines, { url: d('link'), label: 'Confirm your email' }) };
    }
    case 'registration_notice': {
      const lines = [
        `Someone (maybe you) tried to start a free Insuraa trial for ${d('organizationName')} with this email address.`,
        `This email address can't start another free trial: ${d('reason')}.`,
        'If this was you, sign in with your existing account or contact Insuraa. If it was not you, you can ignore this email; nothing was created.',
      ];
      return { subject: 'About your Insuraa registration', text: `${lines.join('\n\n')}\n\n${d('link')}`, html: page(lines, { url: d('link'), label: 'Sign in to Insuraa' }) };
    }
    case 'capacity_waiting': {
      const lines = [`No Atlas capacity is available for ${d('organizationName')}.`, 'The client is waiting. Register another organization or retry when capacity is available. Nothing paid was created.'];
      return { subject: `Waiting for capacity: ${d('organizationName')}`, text: `${lines.join('\n\n')}\n\n${d('link')}`, html: page(lines, { url: d('link'), label: 'Open the Super Admin panel' }) };
    }
  }
};
