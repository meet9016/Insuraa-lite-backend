/**
 * Shape of an email template. A template is a pure function from its data to EmailContent;
 * the layout (design/layout.ts) adds the frame and produces HTML + plain text.
 *
 * `required` lists the data keys the business code must pass: send() refuses an email whose
 * data is incomplete instead of mailing "Join  on Insuraa". `sample` feeds the preview and the
 * test-send tools (never real people or real tokens).
 */
import type { EmailContent } from '../design/layout.js';

export type EmailData = Record<string, string | number>;

export interface TemplateContext {
  /** CLIENT_URL without a trailing slash. */
  appUrl: string;
  /** SUPERADMIN_CLIENT_URL without a trailing slash. */
  adminUrl: string;
  /** SUPPORT_CONTACT, or "Insuraa support". */
  contact: string;
}

export type TemplateGroup = 'account' | 'workspace' | 'platform' | 'customer';

export interface TemplateDef {
  group: TemplateGroup;
  /** What the email is and when it is sent (preview index, documentation). */
  description: string;
  required: readonly string[];
  sample: EmailData;
  build(d: (key: string) => string, data: EmailData, ctx: TemplateContext): EmailContent;
}

export const defineTemplates = <T extends Record<string, TemplateDef>>(defs: T): T => defs;

/** "1 day" / "3 days". */
export const days = (n: number | string) => `${n} ${Number(n) === 1 ? 'day' : 'days'}`;

export const ROLE_LABELS: Record<string, string> = {
  owner: 'Owner',
  admin: 'Administrator',
  manager: 'Manager',
  agent: 'Agent',
  sub_agent: 'Sub-agent',
  staff: 'Staff member',
  viewer: 'Viewer',
};
export const roleLabel = (role: string) => ROLE_LABELS[role] ?? role.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? '';
