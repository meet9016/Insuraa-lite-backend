/**
 * EmailJob (platform collection `emailjobs`): the email queue AND the delivery log, one row per
 * email. Replaces the former `emaildeliveries` log.
 *
 * Lifecycle: PENDING -> PROCESSING -> SENT
 *                                  -> RETRYING -> PROCESSING ... (temporary errors, backoff)
 *                                  -> FAILED (permanent error, or attempts used up)
 *
 * What is stored: template, recipient, subject, tenant/related record, status, attempts, error
 * category and the SMTP reply code / message id. The template data (which can hold a reset link,
 * an invitation token or an OTP) is stored ENCRYPTED (emailPayload.ts) only while the job can
 * still be sent, and removed when it reaches SENT or FAILED. The rendered body is never stored.
 * Finished rows are deleted automatically 90 days later (purgeAt TTL index).
 *
 * Platform database only: every email is a platform event (accounts, invitations, registrations,
 * client lifecycle, customer accounts). tenantId lets a client's rows be found and scoped; no
 * tenant database is ever read or written for email.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { EMAIL_TEMPLATES, EmailTemplate } from './email.registry.js';
import type { EncryptedPayload } from './emailPayload.js';

export const EMAIL_JOB_STATUSES = ['PENDING', 'PROCESSING', 'RETRYING', 'SENT', 'FAILED'] as const;
export type EmailJobStatus = (typeof EMAIL_JOB_STATUSES)[number];

export const EMAIL_ERROR_CATEGORIES = [
  'NOT_CONFIGURED',
  'INVALID_RECIPIENT',
  'TEMPLATE_DATA_INVALID',
  'AUTH_FAILED',
  'CONNECTION_FAILED',
  'TIMEOUT',
  'REJECTED',
  'TEMPORARY',
  'PAYLOAD_UNREADABLE',
  'WORKER_LOST',
  'UNKNOWN',
] as const;
export type EmailErrorCategory = (typeof EMAIL_ERROR_CATEGORIES)[number];

export interface IEmailJob {
  _id: Types.ObjectId;
  template: EmailTemplate;
  to: string;
  subject: string;
  status: EmailJobStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  lockedBy: string | null;
  lockedUntil: Date | null;
  payload: EncryptedPayload | null;
  dedupeKey: string | null;
  tenantId: Types.ObjectId | null;
  relatedType: string | null;
  relatedId: string | null;
  transport: 'smtp' | 'capture';
  messageId: string | null;
  providerResponse: string | null;
  errorCategory: EmailErrorCategory | null;
  sentAt: Date | null;
  failedAt: Date | null;
  purgeAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const payloadSchema = new Schema<EncryptedPayload>({ v: { type: Number, required: true }, iv: { type: String, required: true }, tag: { type: String, required: true }, data: { type: String, required: true } }, { _id: false });

const emailJobSchema = new Schema<IEmailJob>(
  {
    template: { type: String, enum: EMAIL_TEMPLATES, required: true },
    to: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    subject: { type: String, required: true, maxlength: 300 },
    status: { type: String, enum: EMAIL_JOB_STATUSES, required: true, default: 'PENDING' },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, required: true },
    nextAttemptAt: { type: Date, required: true, default: () => new Date() },
    lockedBy: { type: String, default: null },
    lockedUntil: { type: Date, default: null },
    payload: { type: payloadSchema, default: null },
    dedupeKey: { type: String, default: null, maxlength: 600 },
    tenantId: { type: Schema.Types.ObjectId, default: null },
    relatedType: { type: String, default: null },
    relatedId: { type: String, default: null },
    transport: { type: String, enum: ['smtp', 'capture'], required: true },
    messageId: { type: String, default: null, maxlength: 300 },
    providerResponse: { type: String, default: null, maxlength: 300 },
    errorCategory: { type: String, enum: [...EMAIL_ERROR_CATEGORIES, null], default: null },
    sentAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    purgeAt: { type: Date, default: null },
  },
  { timestamps: true, strict: 'throw' }
);

// The worker's claim query: due jobs in order.
emailJobSchema.index({ status: 1, nextAttemptAt: 1 });
emailJobSchema.index({ status: 1, lockedUntil: 1 });
// One email per business event when the caller gives a dedupe key.
emailJobSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
emailJobSchema.index({ relatedType: 1, relatedId: 1, createdAt: -1 });
emailJobSchema.index({ tenantId: 1, createdAt: -1 });
emailJobSchema.index({ to: 1, createdAt: -1 });
emailJobSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const EmailJob: Model<IEmailJob> = model<IEmailJob>('EmailJob', emailJobSchema);

export const PURGE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
