/**
 * Email transports.
 *
 * SmtpTransport  every environment except tests. One pooled Nodemailer transporter is created
 *                lazily and reused (a few long-lived connections, not one per email), with
 *                connection/greeting/socket timeouts. TLS: SMTP_SECURE (465) or STARTTLS required
 *                on other ports (requireTLS), certificates verified.
 * CaptureTransport  APP_ENV=test only: keeps the last 500 messages in memory (tests read them,
 *                and GET /api/dev/outbox exposes them to the end-to-end tests). Never a default
 *                outside tests.
 *
 * Errors are classified (classifySendError) into a category and whether a retry can help. Error
 * text that could carry a credential is never logged or stored; only the SMTP reply code.
 */
import fs from 'node:fs';
import path from 'node:path';
import nodemailer, { Transporter } from 'nodemailer';
import { env } from '../../../config/env.js';
import { EMAIL_ASSET_DIR, emailConfig } from './email.config.js';
import type { EmailErrorCategory } from './emailJob.model.js';
import type { EmailTemplate } from './email.registry.js';

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  template: EmailTemplate;
  /** Files from public/email-assets to attach as cid: images (inline asset mode). */
  inlineAssets: string[];
  /** Stable per job: lets receiving servers and logs recognise a retried message. */
  messageId: string;
}

export interface SendReceipt {
  messageId: string | null;
  response: string | null;
}

export interface EmailTransport {
  readonly name: 'smtp' | 'capture';
  send(message: OutgoingEmail): Promise<SendReceipt>;
}

export class EmailSendError extends Error {
  constructor(
    readonly category: EmailErrorCategory,
    readonly retryable: boolean,
    readonly responseCode: number | null = null
  ) {
    super(`Email delivery failed: ${category}${responseCode ? ` (SMTP ${responseCode})` : ''}`);
    this.name = 'EmailSendError';
  }
}

/** Maps a Nodemailer/socket error to a category. Never reads or returns the error message. */
export const classifySendError = (error: unknown): EmailSendError => {
  if (error instanceof EmailSendError) return error;
  const e = (error ?? {}) as { code?: string; responseCode?: number; command?: string };
  const rc = typeof e.responseCode === 'number' ? e.responseCode : null;
  const command = String(e.command ?? '').toUpperCase();
  if (e.code === 'EAUTH' || rc === 535 || rc === 534 || rc === 530) return new EmailSendError('AUTH_FAILED', true, rc);
  if (e.code === 'EENVELOPE' || (rc !== null && rc >= 500 && command.startsWith('RCPT'))) return new EmailSendError('INVALID_RECIPIENT', false, rc);
  if (rc !== null && rc >= 500) return new EmailSendError('REJECTED', false, rc);
  if (rc !== null && rc >= 400) return new EmailSendError('TEMPORARY', true, rc);
  if (e.code === 'ETIMEDOUT') return new EmailSendError('TIMEOUT', true, rc);
  if (e.code && ['ECONNECTION', 'ESOCKET', 'EDNS', 'ETLS', 'ECONNREFUSED', 'ECONNRESET', 'EPROTOCOL'].includes(e.code)) return new EmailSendError('CONNECTION_FAILED', true, rc);
  return new EmailSendError('UNKNOWN', true, rc);
};

// ---------------------------------------------------------------- SMTP

const assetCache = new Map<string, Buffer>();
const assetFile = (file: string): Buffer | null => {
  if (!/^[a-z0-9-]+\.(png|gif)$/.test(file)) return null;
  if (!assetCache.has(file)) {
    try {
      assetCache.set(file, fs.readFileSync(path.join(EMAIL_ASSET_DIR, file)));
    } catch {
      return null;
    }
  }
  return assetCache.get(file)!;
};

export class SmtpTransport implements EmailTransport {
  readonly name = 'smtp' as const;
  private transporter: Transporter | null = null;

  private get(): Transporter {
    if (!emailConfig.smtpConfigured) throw new EmailSendError('NOT_CONFIGURED', false);
    if (!this.transporter) {
      this.transporter = nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        requireTLS: !env.SMTP_SECURE,
        auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
        pool: true,
        maxConnections: Math.min(env.EMAIL_WORKER_CONCURRENCY, 5),
        maxMessages: 100,
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 30_000,
        tls: { minVersion: 'TLSv1.2' },
        // Message content can never pull local files or URLs into an email.
        disableFileAccess: true,
        disableUrlAccess: true,
        logger: false,
        debug: false,
      });
    }
    return this.transporter;
  }

  async send(message: OutgoingEmail): Promise<SendReceipt> {
    const attachments = message.inlineAssets.flatMap((file) => {
      const content = assetFile(file);
      return content ? [{ filename: file, content, cid: file, contentDisposition: 'inline' as const }] : [];
    });
    try {
      const info = await this.get().sendMail({
        from: emailConfig.from(),
        to: message.to,
        replyTo: emailConfig.replyTo(),
        subject: message.subject,
        text: message.text,
        html: message.html,
        messageId: message.messageId,
        attachments,
        headers: { 'X-Insuraa-Template': message.template, 'Auto-Submitted': 'auto-generated' },
      });
      return { messageId: info.messageId ?? null, response: typeof info.response === 'string' ? info.response.slice(0, 3) : null };
    } catch (error) {
      throw classifySendError(error);
    }
  }

  /** Checks the connection and login. Used at startup and by the test-send script. */
  async verify(): Promise<{ ok: true } | { ok: false; category: EmailErrorCategory }> {
    try {
      await this.get().verify();
      return { ok: true };
    } catch (error) {
      return { ok: false, category: classifySendError(error).category };
    }
  }

  close(): void {
    this.transporter?.close();
    this.transporter = null;
  }
}

// ---------------------------------------------------------------- capture (tests only)

export interface CapturedEmail extends Omit<OutgoingEmail, 'inlineAssets' | 'messageId'> {
  from: string;
  sentAt: Date;
}

export class CaptureTransport implements EmailTransport {
  readonly name = 'capture' as const;
  readonly messages: CapturedEmail[] = [];
  /** Set by tests to simulate failures: the next N sends fail with this category. */
  failNext = 0;
  failWith: EmailErrorCategory = 'CONNECTION_FAILED';

  async send(message: OutgoingEmail): Promise<SendReceipt> {
    if (this.failNext > 0) {
      this.failNext--;
      const permanent = this.failWith === 'INVALID_RECIPIENT' || this.failWith === 'REJECTED';
      throw new EmailSendError(this.failWith, !permanent);
    }
    const { name, address } = emailConfig.from();
    this.messages.push({ to: message.to, subject: message.subject, html: message.html, text: message.text, template: message.template, from: `${name} <${address}>`, sentAt: new Date() });
    if (this.messages.length > 500) this.messages.shift();
    return { messageId: message.messageId, response: '250' };
  }
}

/** The capture used by tests (kept under its historical name). */
export const outbox = new CaptureTransport();
export const smtpTransport = new SmtpTransport();

let override: EmailTransport | null = null;
/** Tests may replace the transport. */
export const setEmailTransport = (next: EmailTransport | null): void => {
  override = next;
};
export const currentTransport = (): EmailTransport => override ?? (emailConfig.delivery === 'capture' ? outbox : smtpTransport);
