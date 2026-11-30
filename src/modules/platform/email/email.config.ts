/**
 * Email settings derived from the validated environment, in one place.
 *
 * Delivery: SMTP (Nodemailer) in development and production. Under APP_ENV=test every email goes
 * to an in-memory capture instead (tests can never reach a real inbox, like OPENAI_BASE_URL).
 *
 * Images (logo, banners) — two modes, chosen automatically:
 *   hosted   EMAIL_ASSET_BASE_URL is a public http(s) URL (not localhost or a private address):
 *            <img src> points there. Best for production: small emails, images cached by clients.
 *   inline   otherwise: the few small files an email uses are attached to it and referenced as
 *            cid: images. Works in every inbox with zero setup, so development emails look exactly
 *            like production ones.
 */
import path from 'node:path';
import { env } from '../../../config/env.js';

/** public/email-assets of the backend (same depth from src/ and dist/). */
export const EMAIL_ASSET_DIR = path.resolve(__dirname, '../../../../public/email-assets');

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1\]?$|.*\.local$)/i;

const hostedBase = (): string | null => {
  const base = env.EMAIL_ASSET_BASE_URL;
  if (!base) return null;
  try {
    const url = new URL(base);
    if (!/^https?:$/.test(url.protocol) || PRIVATE_HOST.test(url.hostname)) return null;
    return base;
  } catch {
    return null;
  }
};

export const emailConfig = {
  /** 'capture' only under APP_ENV=test. */
  get delivery(): 'smtp' | 'capture' {
    return env.APP_ENV === 'test' ? 'capture' : 'smtp';
  },
  get smtpConfigured(): boolean {
    return Boolean(env.SMTP_HOST && env.SMTP_FROM_EMAIL);
  },
  /** Something can actually deliver email (SMTP configured, or the test capture). */
  get available(): boolean {
    return this.delivery === 'capture' || this.smtpConfigured;
  },
  get assetMode(): 'hosted' | 'inline' {
    return hostedBase() ? 'hosted' : 'inline';
  },
  assetUrl(file: string): string {
    const base = hostedBase();
    return base ? `${base}/${file}` : `cid:${file}`;
  },
  from(): { name: string; address: string } {
    return { name: env.SMTP_FROM_NAME, address: env.SMTP_FROM_EMAIL ?? 'no-reply@insuraa.invalid' };
  },
  replyTo(): string | undefined {
    return env.SMTP_REPLY_TO;
  },
  appUrl: () => env.CLIENT_URL.replace(/\/+$/, ''),
  adminUrl: () => env.SUPERADMIN_CLIENT_URL.replace(/\/+$/, ''),
  contact: () => env.SUPPORT_CONTACT ?? 'Insuraa support',
};

/** "24 Nov 2026" (India time). */
export const emailDate = (d: Date): string => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(d);

/** "24 Nov 2026, 3:15 pm IST". */
export const emailDateTime = (d: Date): string =>
  `${new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).format(d)} IST`;
