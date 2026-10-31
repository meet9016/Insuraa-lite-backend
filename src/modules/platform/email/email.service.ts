/**
 * Provider-independent email sending.
 *
 * EmailService.send() renders a template, hands it to the configured transport and records the
 * outcome in EmailDelivery (no body, no link). It never throws because of delivery: callers get
 * { delivered: false } and decide (e.g. an invitation stays PENDING and can be resent). Nothing is
 * written to application logs except template name and outcome.
 *
 * Transports (EMAIL_TRANSPORT):
 * - outbox: keeps the last 200 messages in memory. Tests read them directly; in development
 *   they are readable at GET /api/dev/outbox (never mounted in production). For local use only.
 * - disabled: sends nothing (status SKIPPED).
 * A real provider (SMTP or an API) is added by implementing EmailTransport; none is configured yet.
 */
import { env } from '../../../config/env.js';
import { EmailDelivery } from './emailDelivery.model.js';
import { EmailTemplate, renderEmail } from './email.templates.js';

export interface OutgoingEmail {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  template: EmailTemplate;
  sentAt: Date;
}

export interface EmailTransport {
  readonly name: string;
  send(message: OutgoingEmail): Promise<void>;
}

class OutboxTransport implements EmailTransport {
  readonly name = 'outbox';
  readonly messages: OutgoingEmail[] = [];
  /** Set by tests to simulate a provider outage. */
  failNext = 0;
  async send(message: OutgoingEmail): Promise<void> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('Simulated email delivery failure');
    }
    this.messages.push(message);
    if (this.messages.length > 200) this.messages.shift();
  }
}

class DisabledTransport implements EmailTransport {
  readonly name = 'disabled';
  async send(): Promise<void> {
    /* intentionally sends nothing */
  }
}

export const outbox = new OutboxTransport();
let transport: EmailTransport = env.EMAIL_TRANSPORT === 'outbox' ? outbox : new DisabledTransport();

/** For tests or a future provider: replace the transport. */
export const setEmailTransport = (next: EmailTransport): void => {
  transport = next;
};

export interface SendEmailInput {
  template: EmailTemplate;
  to: string;
  data: Record<string, string | number>;
  related?: { type: string; id: string };
}

export class EmailService {
  static async send(input: SendEmailInput): Promise<{ delivered: boolean }> {
    const rendered = renderEmail(input.template, input.data);
    const to = input.to.toLowerCase().trim();
    let status: 'SENT' | 'FAILED' | 'SKIPPED' = transport.name === 'disabled' ? 'SKIPPED' : 'SENT';
    let errorCode: string | null = null;
    try {
      await transport.send({ ...rendered, to, from: env.EMAIL_FROM, template: input.template, sentAt: new Date() });
    } catch {
      status = 'FAILED';
      errorCode = 'EMAIL_DELIVERY_FAILED';
    }
    await EmailDelivery.create({
      template: input.template,
      to,
      status,
      transport: transport.name,
      relatedType: input.related?.type ?? null,
      relatedId: input.related?.id ?? null,
      errorCode,
    }).catch(() => undefined);
    if (status === 'FAILED') console.warn(`✉️ Email "${input.template}" could not be delivered (will need a retry).`);
    return { delivered: status === 'SENT' };
  }
}
