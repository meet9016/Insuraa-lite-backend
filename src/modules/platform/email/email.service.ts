/**
 * EmailService: the only way Insuraa sends email.
 *
 * send() validates and records an email job, then either hands it to the background worker
 * (EMAIL_QUEUE_ENABLED, the default) or delivers it before returning (queue disabled; always the
 * case in tests). Either way the same processJob() delivers it, so retries, logging and status
 * are identical. send() never throws because of email: callers get an outcome and decide.
 *
 *   outcome          accepted  meaning
 *   QUEUED           yes       stored; the worker sends it shortly (retries temporary errors)
 *   SENT             yes       the SMTP server accepted it (queue disabled)
 *   DUPLICATE        yes       the same business event (dedupeKey) was already emailed
 *   FAILED           no        invalid recipient / incomplete data / permanent SMTP error
 *   NOT_CONFIGURED   no        SMTP is not configured; recorded as FAILED, nothing pretends success
 *
 * "accepted" never means "delivered": the final SENT/FAILED of a queued email is reported to the
 * listener registered for its relatedType (onDeliveryResult), e.g. an invitation's emailStatus.
 *
 * Retries: temporary errors (connection, timeout, 4xx, login) are retried EMAIL_RETRY_LIMIT times
 * with exponential backoff (30 s, 2 min, 8 min, ... max 1 h); permanent ones (bad recipient, 5xx
 * rejection, incomplete data) fail at once. Logs carry job id, template and category only: never a
 * recipient's data, a link, a token, an OTP or an SMTP credential.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { emailConfig } from './email.config.js';
import { EmailTemplate, renderEmail, TemplateDataError } from './email.registry.js';
import { EmailErrorCategory, EmailJob, IEmailJob, PURGE_AFTER_MS } from './emailJob.model.js';
import { decryptPayload, encryptPayload } from './emailPayload.js';
import { classifySendError, currentTransport, EmailSendError } from './email.transport.js';
import type { EmailData } from './templates/types.js';

export { outbox, setEmailTransport } from './email.transport.js';
export type { EmailTemplate } from './email.registry.js';

export interface SendEmailInput {
  template: EmailTemplate;
  to: string;
  data: EmailData;
  /** The record this email is about (invitation, registration, tenant...). */
  related?: { type: string; id: string };
  /** The agency this email belongs to, when there is one. */
  tenantId?: Types.ObjectId | string | null;
  /** One email per business event: a second send() with the same key is a DUPLICATE. */
  dedupeKey?: string;
  /**
   * Id for the job, chosen by the caller (newJobId()) when it must store it BEFORE sending, so
   * the delivery listener can match the result to the record even if the worker is faster.
   */
  jobId?: Types.ObjectId;
}

export type SendOutcome = 'QUEUED' | 'SENT' | 'DUPLICATE' | 'FAILED' | 'NOT_CONFIGURED';

export interface SendResult {
  outcome: SendOutcome;
  /** Stored for delivery or already sent. */
  accepted: boolean;
  /** The SMTP server accepted it during this call (queue disabled). */
  delivered: boolean;
  jobId: string | null;
  errorCategory: EmailErrorCategory | null;
}

export interface DeliveryResult {
  jobId: string;
  template: EmailTemplate;
  relatedId: string | null;
  status: 'SENT' | 'FAILED';
  errorCategory: EmailErrorCategory | null;
}

const LEASE_MS = 2 * 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;

/** Practical address check (RFC 5321 lengths, one @, a dotted domain, no spaces or brackets). */
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const isValidRecipient = (to: string): boolean => to.length <= 254 && EMAIL_RE.test(to) && !to.includes('..');

export const newJobId = (): Types.ObjectId => new Types.ObjectId();

/** The status to show on a record (invitation...) right after send(). */
export const deliveryStatusOf = (result: SendResult): 'SENT' | 'QUEUED' | 'FAILED' => (result.outcome === 'SENT' ? 'SENT' : result.accepted ? 'QUEUED' : 'FAILED');

/** Something can deliver email right now (SMTP configured, or the test capture). */
export const isAvailable = (): boolean => emailConfig.available;

// ---------------------------------------------------------------- delivery listeners

type Listener = (result: DeliveryResult) => Promise<void> | void;
const listeners = new Map<string, Listener[]>();

/** Called once with the final SENT/FAILED of every email related to `relatedType`. */
export const onDeliveryResult = (relatedType: string, listener: Listener): void => {
  listeners.set(relatedType, [...(listeners.get(relatedType) ?? []), listener]);
};

const notify = async (job: Pick<IEmailJob, '_id' | 'template' | 'relatedType' | 'relatedId'>, status: 'SENT' | 'FAILED', errorCategory: EmailErrorCategory | null) => {
  for (const listener of listeners.get(job.relatedType ?? '') ?? []) {
    try {
      await listener({ jobId: job._id.toString(), template: job.template, relatedId: job.relatedId, status, errorCategory });
    } catch (error) {
      console.error(`✉️ Delivery listener for ${job.relatedType} failed on job ${job._id.toString()}: ${(error as Error).name}`);
    }
  }
};

// ---------------------------------------------------------------- worker wake-up

let nudge: () => void = () => undefined;
/** The email worker registers itself here so a new job is picked up at once. */
export const setEmailNudge = (fn: () => void): void => {
  nudge = fn;
};

let warnedNotConfigured = false;

// ---------------------------------------------------------------- send

const base = (input: SendEmailInput, to: string, subject: string) => ({
  template: input.template,
  to,
  subject: subject.slice(0, 300),
  maxAttempts: env.EMAIL_RETRY_LIMIT + 1,
  tenantId: input.tenantId ? new Types.ObjectId(String(input.tenantId)) : null,
  relatedType: input.related?.type ?? null,
  relatedId: input.related?.id ?? null,
  transport: currentTransport().name,
});

/** Records an email that can't be sent at all (nothing to retry). */
const recordRejected = async (input: SendEmailInput, to: string, subject: string, category: EmailErrorCategory): Promise<string | null> => {
  const now = new Date();
  const job = await EmailJob.create({ ...(input.jobId ? { _id: input.jobId } : {}), ...base(input, to.slice(0, 254) || 'invalid', subject || input.template), status: 'FAILED', errorCategory: category, failedAt: now, purgeAt: new Date(now.getTime() + PURGE_AFTER_MS), dedupeKey: null }).catch(() => null);
  return job?._id.toString() ?? null;
};

const failed = (outcome: 'FAILED' | 'NOT_CONFIGURED', jobId: string | null, category: EmailErrorCategory): SendResult => ({ outcome, accepted: false, delivered: false, jobId, errorCategory: category });

export const send = async (input: SendEmailInput): Promise<SendResult> => {
  const to = String(input.to ?? '').toLowerCase().trim();

  let subject: string;
  try {
    subject = renderEmail(input.template, input.data).subject;
  } catch (error) {
    if (!(error instanceof TemplateDataError)) throw error;
    console.error(`✉️ Email "${input.template}" not sent: missing data (${error.missing.join(', ')}). This is a bug in the calling code.`);
    return failed('FAILED', await recordRejected(input, to, '', 'TEMPLATE_DATA_INVALID'), 'TEMPLATE_DATA_INVALID');
  }

  if (!isValidRecipient(to)) return failed('FAILED', await recordRejected(input, to, subject, 'INVALID_RECIPIENT'), 'INVALID_RECIPIENT');

  if (!isAvailable()) {
    if (!warnedNotConfigured) {
      warnedNotConfigured = true;
      console.warn('✉️ SMTP is not configured (SMTP_HOST / SMTP_FROM_EMAIL): emails are recorded as FAILED with NOT_CONFIGURED. See .env.example.');
    }
    return failed('NOT_CONFIGURED', await recordRejected(input, to, subject, 'NOT_CONFIGURED'), 'NOT_CONFIGURED');
  }

  const _id = input.jobId ?? new Types.ObjectId();
  const inline = !env.EMAIL_QUEUE_ENABLED;
  const now = new Date();
  let job: IEmailJob;
  try {
    job = (
      await EmailJob.create({
        _id,
        ...base(input, to, subject),
        dedupeKey: input.dedupeKey ?? null,
        payload: encryptPayload(input.data, _id.toString()),
        // Sent right now (queue disabled): this call holds the lease and makes attempt 1.
        ...(inline ? { status: 'PROCESSING', attempts: 1, lockedBy: `inline:${process.pid}`, lockedUntil: new Date(now.getTime() + LEASE_MS) } : { status: 'PENDING', nextAttemptAt: now }),
      })
    ).toObject();
  } catch (error) {
    if ((error as { code?: number }).code === 11000 && input.dedupeKey) {
      const existing = await EmailJob.findOne({ dedupeKey: input.dedupeKey }).select('_id').lean();
      return { outcome: 'DUPLICATE', accepted: true, delivered: false, jobId: existing?._id.toString() ?? null, errorCategory: null };
    }
    console.error(`✉️ Email "${input.template}" could not be queued: ${(error as Error).name}`);
    return failed('FAILED', null, 'UNKNOWN');
  }

  if (!inline) {
    nudge();
    return { outcome: 'QUEUED', accepted: true, delivered: false, jobId: _id.toString(), errorCategory: null };
  }
  const status = await processJob(job);
  if (status === 'SENT') return { outcome: 'SENT', accepted: true, delivered: true, jobId: _id.toString(), errorCategory: null };
  if (status === 'RETRYING') return { outcome: 'QUEUED', accepted: true, delivered: false, jobId: _id.toString(), errorCategory: null };
  const after = await EmailJob.findById(_id).select('errorCategory').lean();
  return failed('FAILED', _id.toString(), after?.errorCategory ?? 'UNKNOWN');
};

// ---------------------------------------------------------------- process (worker and inline)

const backoffMs = (attempt: number) => {
  const raw = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 4 ** Math.max(0, attempt - 1));
  return Math.round(raw * (0.8 + Math.random() * 0.4));
};

const messageIdFor = (job: IEmailJob) => `<${job._id.toString()}.${job.template.replace(/_/g, '-')}@${(emailConfig.from().address.split('@')[1] ?? 'insuraa.invalid').toLowerCase()}>`;

/** Ends a job (SENT or FAILED) if this holder still owns its lease, then reports it. */
const finish = async (job: IEmailJob, status: 'SENT' | 'FAILED', set: Record<string, unknown>) => {
  const now = new Date();
  const res = await EmailJob.updateOne(
    { _id: job._id, lockedBy: job.lockedBy },
    { $set: { status, payload: null, lockedBy: null, lockedUntil: null, purgeAt: new Date(now.getTime() + PURGE_AFTER_MS), ...(status === 'SENT' ? { sentAt: now, errorCategory: null } : { failedAt: now }), ...set } }
  );
  if (res.modifiedCount === 1) await notify(job, status, (set.errorCategory as EmailErrorCategory | undefined) ?? null);
};

/**
 * Delivers one claimed job (status PROCESSING, lease held by job.lockedBy, attempts already
 * counted). Returns the job's new status.
 */
export const processJob = async (job: IEmailJob): Promise<'SENT' | 'RETRYING' | 'FAILED'> => {
  const id = job._id.toString();
  const data = decryptPayload(job.payload, id);
  if (!data) {
    await finish(job, 'FAILED', { errorCategory: 'PAYLOAD_UNREADABLE' });
    console.error(`✉️ Email job ${id} (${job.template}) failed: PAYLOAD_UNREADABLE.`);
    return 'FAILED';
  }
  let category: EmailErrorCategory;
  let retryable: boolean;
  let responseCode: number | null = null;
  try {
    const rendered = renderEmail(job.template, data);
    const receipt = await currentTransport().send({
      to: job.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      template: job.template,
      inlineAssets: emailConfig.assetMode === 'inline' ? rendered.assets : [],
      messageId: messageIdFor(job),
    });
    await finish(job, 'SENT', { messageId: receipt.messageId?.slice(0, 300) ?? null, providerResponse: receipt.response });
    return 'SENT';
  } catch (error) {
    if (error instanceof TemplateDataError) {
      category = 'TEMPLATE_DATA_INVALID';
      retryable = false;
    } else {
      const e: EmailSendError = classifySendError(error);
      category = e.category;
      retryable = e.retryable;
      responseCode = e.responseCode;
    }
  }

  const providerResponse = responseCode ? String(responseCode) : null;
  if (!retryable || job.attempts >= job.maxAttempts) {
    await finish(job, 'FAILED', { errorCategory: category, providerResponse });
    console.warn(`✉️ Email job ${id} (${job.template}) failed after ${job.attempts} attempt(s): ${category}${providerResponse ? ` (SMTP ${providerResponse})` : ''}.`);
    return 'FAILED';
  }
  const wait = backoffMs(job.attempts);
  await EmailJob.updateOne(
    { _id: job._id, lockedBy: job.lockedBy },
    { $set: { status: 'RETRYING', nextAttemptAt: new Date(Date.now() + wait), lockedBy: null, lockedUntil: null, errorCategory: category, providerResponse } }
  );
  console.warn(`✉️ Email job ${id} (${job.template}) attempt ${job.attempts}/${job.maxAttempts} failed: ${category}; retrying in ${Math.round(wait / 1000)} s.`);
  nudge();
  return 'RETRYING';
};

/**
 * Claims the next due job for `workerId` (atomic: one holder per job). Also reclaims jobs whose
 * holder died (lease expired); one that already used every attempt fails as WORKER_LOST.
 */
export const claimNext = async (workerId: string): Promise<IEmailJob | null> => {
  const now = new Date();
  const job = await EmailJob.findOneAndUpdate(
    { $or: [{ status: { $in: ['PENDING', 'RETRYING'] }, nextAttemptAt: { $lte: now } }, { status: 'PROCESSING', lockedUntil: { $lt: now } }] },
    { $set: { status: 'PROCESSING', lockedBy: workerId, lockedUntil: new Date(now.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, returnDocument: 'after' }
  ).lean();
  if (!job) return null;
  if (job.attempts > job.maxAttempts) {
    await finish(job, 'FAILED', { errorCategory: 'WORKER_LOST' });
    return claimNext(workerId);
  }
  return job;
};

/** Counts by status (developer tools). */
export const stats = async (): Promise<Record<string, number>> => {
  const rows = await EmailJob.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$status', n: { $sum: 1 } } }]);
  return Object.fromEntries(rows.map((r) => [r._id, r.n]));
};
