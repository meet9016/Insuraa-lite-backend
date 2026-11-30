/**
 * Developer tools for email templates: list them, render any one with its sample data (HTML or
 * plain text, any language), and send one to a test inbox through the real pipeline (queue,
 * SMTP, job log). Used by the development routes (email.dev.routes.ts, never in production) and
 * the CLI scripts (npm run email:preview / email:test).
 *
 * Sample data only: no real person, token or code is ever rendered here.
 */
import { EMAIL_TEMPLATES, EmailTemplate, isEmailTemplate, renderEmail, TEMPLATES } from './email.registry.js';
import * as EmailService from './email.service.js';
import type { EmailLanguage } from './design/layout.js';

export const LANGUAGES: EmailLanguage[] = ['en', 'hi', 'gu'];

export const listTemplates = () =>
  EMAIL_TEMPLATES.map((name) => ({
    name,
    group: TEMPLATES[name].group,
    description: TEMPLATES[name].description,
    languages: TEMPLATES[name].group === 'customer' ? LANGUAGES : (['en'] as EmailLanguage[]),
    requiredData: TEMPLATES[name].required,
  }));

export const sampleData = (template: EmailTemplate, language: EmailLanguage = 'en') => ({
  ...TEMPLATES[template].sample,
  ...(TEMPLATES[template].group === 'customer' ? { language } : {}),
});

export const parseLanguage = (value: unknown): EmailLanguage => (value === 'hi' || value === 'gu' ? value : 'en');

export const preview = (template: string, language: EmailLanguage, assetBase: string) => {
  if (!isEmailTemplate(template)) return null;
  return renderEmail(template, sampleData(template, language), { assetBase });
};

/** Sends the template with sample data to `to` through EmailService (recorded as a DevTest job). */
export const sendTest = async (template: string, to: string, language: EmailLanguage) => {
  if (!isEmailTemplate(template)) return null;
  return EmailService.send({ template, to, data: sampleData(template, language), related: { type: 'DevTest', id: template } });
};
