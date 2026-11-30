/**
 * Email worker: delivers queued email jobs (modules/platform/email) in the background, so no
 * request waits for the SMTP server.
 *
 * Runs on every API instance (like the extraction worker): claiming is atomic, so several
 * instances share the queue without sending a job twice. Up to EMAIL_WORKER_CONCURRENCY jobs at
 * once per instance. It wakes up immediately when a job is queued (nudge) and polls every 5 s
 * for retries that became due. Jobs survive restarts (MongoDB): an instance that dies mid-send
 * leaves a lease that expires after 2 minutes, then the job is claimed again.
 *
 * At startup it checks the SMTP connection and login once and logs the outcome (host, port and a
 * masked user only). Not used under APP_ENV=test unless a test starts it.
 */
import crypto from 'node:crypto';
import os from 'node:os';
import { env } from '../config/env.js';
import { emailConfig } from '../modules/platform/email/email.config.js';
import { claimNext, processJob, setEmailNudge } from '../modules/platform/email/email.service.js';
import { smtpTransport } from '../modules/platform/email/email.transport.js';

const POLL_MS = 5_000;

const maskUser = (user?: string) => (user ? user.replace(/^(.)[^@]*(@.*)?$/, (_m, a: string, b?: string) => `${a}***${b ?? ''}`) : '(no login)');

export class EmailWorker {
  readonly id = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`.slice(0, 128);
  private timer?: NodeJS.Timeout;
  private active = new Set<Promise<void>>();
  private filling = false;
  private again = false;
  private stopped = true;

  constructor(private readonly concurrency = env.EMAIL_WORKER_CONCURRENCY) {}

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    setEmailNudge(() => this.nudge());
    this.timer = setInterval(() => this.nudge(), POLL_MS);
    this.timer.unref();
    void this.checkSmtp();
    this.nudge();
  }

  /** Fills free slots with due jobs. Safe to call any time, as often as needed. */
  nudge(): void {
    if (this.stopped) return;
    if (this.filling) {
      this.again = true;
      return;
    }
    this.filling = true;
    void this.fill().finally(() => {
      this.filling = false;
      if (this.again) {
        this.again = false;
        this.nudge();
      }
    });
  }

  private async fill(): Promise<void> {
    while (!this.stopped && this.active.size < this.concurrency) {
      let job;
      try {
        job = await claimNext(this.id);
      } catch (error) {
        console.error(`✉️ Email worker could not read the queue: ${(error as Error).name}`);
        return;
      }
      if (!job) return;
      const run = processJob(job)
        .then(() => undefined)
        .catch((error) => console.error(`✉️ Email job ${job._id.toString()} crashed: ${(error as Error).name}`))
        .finally(() => {
          this.active.delete(run);
          this.nudge();
        });
      this.active.add(run);
    }
  }

  private async checkSmtp(): Promise<void> {
    if (emailConfig.delivery !== 'smtp') return;
    if (!emailConfig.smtpConfigured) return; // env validation already warned
    const where = `${env.SMTP_HOST}:${env.SMTP_PORT} as ${maskUser(env.SMTP_USER)}`;
    const result = await smtpTransport.verify();
    if (result.ok) console.log(`✉️ SMTP ready (${where}); images ${emailConfig.assetMode === 'hosted' ? `from ${env.EMAIL_ASSET_BASE_URL}` : 'attached inline'}.`);
    else console.warn(`✉️ SMTP check failed (${where}): ${result.category}. Emails stay queued and are retried; check the SMTP_* settings.`);
  }

  /** Stops claiming and waits (up to 8 s) for emails already being sent. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    setEmailNudge(() => undefined);
    await Promise.race([Promise.allSettled([...this.active]), new Promise((r) => setTimeout(r, 8_000))]);
    smtpTransport.close();
  }
}

let shared: EmailWorker | undefined;
export const emailWorker = (): EmailWorker => (shared ??= new EmailWorker());
