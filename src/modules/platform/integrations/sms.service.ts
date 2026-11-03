/**
 * SMS sending for registration OTPs (provider chosen by SMS_PROVIDER).
 *
 * - outbox: development and tests only (refused when APP_ENV=production by env validation). Keeps the
 *   last 200 messages in memory; readable at GET /api/dev/sms in development.
 * - disabled: nothing can be sent, so phone verification (and registration) is unavailable.
 * A real provider is added by implementing SmsTransport and wiring it here; none is connected yet,
 * and no credentials are invented. Message bodies are never logged.
 */
import { env } from '../../../config/env.js';

export interface OutgoingSms {
  to: string;
  text: string;
  purpose: 'registration_otp';
  sentAt: Date;
}

export interface SmsTransport {
  readonly name: string;
  readonly available: boolean;
  send(message: OutgoingSms): Promise<void>;
}

class SmsOutbox implements SmsTransport {
  readonly name = 'outbox';
  readonly available = true;
  readonly messages: OutgoingSms[] = [];
  async send(message: OutgoingSms): Promise<void> {
    this.messages.push(message);
    if (this.messages.length > 200) this.messages.shift();
  }
}

class DisabledSms implements SmsTransport {
  readonly name = 'disabled';
  readonly available = false;
  async send(): Promise<void> {
    throw new Error('SMS sending is not configured.');
  }
}

export const smsOutbox = new SmsOutbox();
let transport: SmsTransport = env.SMS_PROVIDER === 'outbox' ? smsOutbox : new DisabledSms();

/** Tests: swap the transport. */
export const setSmsTransport = (next: SmsTransport): void => {
  transport = next;
};

/** Whether SMS can be sent right now (the configured transport is available). */
export const isAvailable = (): boolean => transport.available;

/** Sends one SMS; returns false (and logs only the outcome) when it could not be delivered. */
export const send = async (to: string, text: string, purpose: OutgoingSms['purpose']): Promise<boolean> => {
  try {
    await transport.send({ to, text, purpose, sentAt: new Date() });
    return true;
  } catch {
    console.warn(`📱 SMS (${purpose}) could not be sent via ${transport.name}.`);
    return false;
  }
};
