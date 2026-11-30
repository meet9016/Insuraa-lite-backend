/**
 * Template registry: every email Insuraa sends, by name, and the one function that renders it.
 *
 *   account     email_verification, registration_notice, password_reset, password_changed
 *   workspace   invitation, invitation_reminder, registration_completed, workspace_ready,
 *               trial_reminder, trial_expired, subscription_past_due, subscription_suspended
 *   platform    provisioning_failed, capacity_waiting, trial_expired_admin, cleanup_eligible
 *   customer    customer_invitation, customer_otp, customer_password_reset_otp,
 *               customer_password_changed, customer_account_activated, customer_agency_linked
 *
 * renderEmail() is pure (no I/O): it returns subject, preheader, HTML, plain text and the image
 * files the HTML uses (attached as cid: images when assets are not hosted).
 */
import { env } from '../../../config/env.js';
import { renderLayout } from './design/layout.js';
import { emailConfig } from './email.config.js';
import { accountTemplates } from './templates/account.templates.js';
import { customerTemplates } from './templates/customer.templates.js';
import { platformTemplates } from './templates/platform.templates.js';
import { EmailData, TemplateContext, TemplateDef } from './templates/types.js';
import { workspaceTemplates } from './templates/workspace.templates.js';

export const TEMPLATES = { ...accountTemplates, ...workspaceTemplates, ...platformTemplates, ...customerTemplates } satisfies Record<string, TemplateDef>;

export type EmailTemplate = keyof typeof TEMPLATES;
export const EMAIL_TEMPLATES = Object.keys(TEMPLATES) as EmailTemplate[];
export const isEmailTemplate = (name: string): name is EmailTemplate => Object.prototype.hasOwnProperty.call(TEMPLATES, name);

export interface RenderedEmail {
  subject: string;
  preheader: string;
  html: string;
  text: string;
  /** Files from public/email-assets referenced by the HTML. */
  assets: string[];
}

export class TemplateDataError extends Error {
  constructor(
    readonly template: string,
    readonly missing: string[]
  ) {
    super(`Email template "${template}" is missing: ${missing.join(', ')}`);
    this.name = 'TemplateDataError';
  }
}

/** Data keys a template needs that are missing or empty. */
export const missingData = (template: EmailTemplate, data: EmailData): string[] =>
  TEMPLATES[template].required.filter((key) => data[key] === undefined || data[key] === null || String(data[key]).trim() === '');

const context = (): TemplateContext => ({ appUrl: emailConfig.appUrl(), adminUrl: emailConfig.adminUrl(), contact: emailConfig.contact() });

export interface RenderOptions {
  now?: Date;
  /** Previews: load images from this base (e.g. /email-assets) instead of the delivery mode. */
  assetBase?: string;
}

export const renderEmail = (template: EmailTemplate, data: EmailData, options: RenderOptions = {}): RenderedEmail => {
  const now = options.now ?? new Date();
  const missing = missingData(template, data);
  if (missing.length) throw new TemplateDataError(template, missing);
  const def = TEMPLATES[template];
  const d = (key: string) => (data[key] === undefined || data[key] === null ? '' : String(data[key]));
  const content = def.build(d, data, context());
  const used = new Set<string>();
  const assets = {
    url: (file: string) => {
      used.add(file);
      return options.assetBase !== undefined ? `${options.assetBase}/${file}` : emailConfig.assetUrl(file);
    },
  };
  const { html, text } = renderLayout(content, { asset: assets.url, appUrl: emailConfig.appUrl(), supportContact: env.SUPPORT_CONTACT, replyable: Boolean(env.SMTP_REPLY_TO), year: now.getFullYear() });
  return { subject: content.subject, preheader: content.preheader, html, text, assets: [...used] };
};
