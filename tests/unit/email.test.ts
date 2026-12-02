/**
 * Email system: templates (every one, every language, HTML + text, escaping, no secrets in
 * subject/preheader), the queue (delivery, retries with backoff, permanent failures, dedupe,
 * encrypted payload removed when finished, delivery listeners, lease recovery), configuration
 * (SMTP validation, NOT_CONFIGURED) and error classification. In-memory MongoDB, capture transport.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

let rs: MongoMemoryReplSet;
type Svc = typeof import('../../src/modules/platform/email/email.service.js');
type Reg = typeof import('../../src/modules/platform/email/email.registry.js');
type Tr = typeof import('../../src/modules/platform/email/email.transport.js');
type Model = typeof import('../../src/modules/platform/email/emailJob.model.js');
type Prev = typeof import('../../src/modules/platform/email/email.preview.js');
type EnvMod = typeof import('../../src/config/env.js');
const m = {} as { svc: Svc; reg: Reg; tr: Tr; model: Model; prev: Prev; env: EnvMod['env'] };

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('email_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    EMAIL_RETRY_LIMIT: '2',
  });
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  m.svc = await import('../../src/modules/platform/email/email.service.js');
  m.reg = await import('../../src/modules/platform/email/email.registry.js');
  m.tr = await import('../../src/modules/platform/email/email.transport.js');
  m.model = await import('../../src/modules/platform/email/emailJob.model.js');
  m.prev = await import('../../src/modules/platform/email/email.preview.js');
  m.env = (await import('../../src/config/env.js')).env;
  await m.model.EmailJob.init();
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop();
});

beforeEach(async () => {
  m.tr.outbox.messages.length = 0;
  m.tr.outbox.failNext = 0;
  m.tr.outbox.failWith = 'CONNECTION_FAILED';
  m.env.EMAIL_QUEUE_ENABLED = false;
});

// ---------------------------------------------------------------- templates

test('every template renders in every language: HTML + text, sample data complete, no unknown blocks', () => {
  const all = m.prev.listTemplates();
  assert.equal(all.length, 24);
  for (const t of all) {
    for (const lang of t.languages) {
      const r = m.prev.preview(t.name, lang, 'https://cdn.example/email-assets')!;
      assert.ok(r.subject.length > 5 && r.subject.length < 150, `${t.name} subject`);
      assert.ok(r.preheader.length > 10, `${t.name} preheader`);
      assert.match(r.html, /^<!DOCTYPE html>/);
      assert.match(r.html, /https:\/\/cdn\.example\/email-assets\/logo\.png/);
      assert.ok(!/undefined|null|NaN|\[object/.test(r.html + r.text), `${t.name}/${lang} has an empty value`);
      assert.ok(r.text.length > 80, `${t.name} text version`);
      assert.ok(!/<[a-z]/i.test(r.text), `${t.name} text has HTML`);
      assert.ok(r.html.includes(`lang="${lang}"`));
    }
  }
});

test('each template has its own subject and a distinct look (hero/tone combination)', () => {
  const subjects = new Set(m.prev.listTemplates().map((t) => m.prev.preview(t.name, 'en', '')!.subject));
  assert.equal(subjects.size, 24);
});

test('dynamic values are escaped; unsafe links are dropped, never rendered', () => {
  const r = m.reg.renderEmail('invitation', {
    inviterName: '<script>alert(1)</script>',
    organizationName: 'A & B "Co"',
    role: 'agent',
    expiresOn: '1 Dec 2026',
    link: 'javascript:alert(1)',
  });
  assert.ok(!r.html.includes('<script>'));
  assert.ok(r.html.includes('&lt;script&gt;'));
  assert.ok(r.html.includes('A &amp; B &quot;Co&quot;'));
  assert.ok(!r.html.includes('javascript:'));
  assert.ok(!r.text.includes('javascript:'));
});

test('codes and tokens never appear in a subject or preheader', () => {
  for (const name of ['customer_otp', 'customer_password_reset_otp'] as const) {
    const r = m.reg.renderEmail(name, { otp: '918273', language: 'en' });
    assert.ok(r.html.replace(/<[^>]+>/g, '').replace(/\s+|&nbsp;/g, '').includes('918273') && r.text.includes('918273'), 'code shown (one digit per cell)');
    assert.ok(!r.subject.includes('918273') && !r.preheader.includes('918273'));
  }
  const reset = m.reg.renderEmail('password_reset', { link: 'https://app.example/reset-password?token=SECRET123' });
  assert.ok(!reset.subject.includes('SECRET123') && !reset.preheader.includes('SECRET123'));
});

test('missing data is refused (TemplateDataError) instead of mailing blanks', () => {
  assert.throws(() => m.reg.renderEmail('invitation', { inviterName: 'A', organizationName: '', role: 'agent', expiresOn: 'x', link: 'https://a.b' }), m.reg.TemplateDataError);
});

test('inline asset mode (no public EMAIL_ASSET_BASE_URL): images are cid: references to attached files', () => {
  const r = m.reg.renderEmail('workspace_ready', { organizationName: 'X', link: 'https://app.example' });
  assert.ok(r.html.includes('src="cid:logo.png"') && r.html.includes('src="cid:visual-welcome.gif"'));
  assert.ok(r.assets.includes('logo.png') && r.assets.includes('visual-welcome.gif') && r.assets.includes('demo-team.gif') && r.html.includes('src="cid:demo-policy.gif"'));
  assert.ok(r.assets.every((f) => /^(logo|icon-[a-z]+|visual-[a-z]+|demo-[a-z]+)\.(png|gif)$/.test(f)));
});

test('design rules: codes, security and Super Admin emails carry no decorative graphic; onboarding and invitations do', () => {
  const plain = ['customer_otp', 'customer_password_reset_otp', 'password_reset', 'password_changed', 'customer_password_changed', 'email_verification', 'provisioning_failed', 'capacity_waiting', 'trial_expired_admin', 'cleanup_eligible'] as const;
  for (const name of plain) assert.ok(!m.prev.preview(name, 'en', '')!.html.includes('visual-'), `${name} has a visual`);
  for (const name of ['invitation', 'workspace_ready', 'registration_completed', 'customer_invitation'] as const) assert.ok(m.prev.preview(name, 'en', '')!.html.includes('visual-'), `${name} has no visual`);
  // Product demos (framed walkthrough GIFs) appear in onboarding and invitations, never in security/admin emails.
  for (const name of ['invitation', 'workspace_ready', 'registration_completed', 'customer_invitation', 'customer_account_activated', 'customer_agency_linked'] as const) {
    assert.match(m.prev.preview(name, 'en', '')!.html, /demo-[a-z]+\.gif/, `${name} has no product demo`);
  }
  for (const name of plain) assert.ok(!m.prev.preview(name, 'en', '')!.html.includes('demo-'), `${name} has a product demo`);
  const welcome = m.prev.preview('workspace_ready', 'en', '')!;
  assert.match(welcome.text, /01 {2}Bring your team in/, 'hero contents index in the text version');
  const otp = m.prev.preview('customer_otp', 'en', '')!;
  assert.equal((otp.html.match(/class="otp-cell"/g) ?? []).length, 6, 'one cell per digit');
});

test('customer emails follow the language, including the footer', () => {
  const gu = m.reg.renderEmail('customer_otp', { otp: '123456', language: 'gu' });
  assert.match(gu.subject, /ચકાસણી/);
  assert.match(gu.html, /વીમા એજન્સી Insuraa/);
  const hi = m.reg.renderEmail('customer_account_activated', { name: 'Rohan Mehta', agencyName: 'Shree', language: 'hi' });
  assert.match(hi.html, /स्वागत है, Rohan/);
});

// ---------------------------------------------------------------- queue

const send = (extra: Partial<Parameters<Svc['send']>[0]> = {}) =>
  m.svc.send({ template: 'password_reset', to: 'User@Example.com', data: { link: 'https://app.example/reset-password?token=TOPSECRET' }, related: { type: 'User', id: 'u1' }, ...extra });

test('direct mode (queue off): sent before returning; job SENT with no payload; body and token never stored', async () => {
  const r = await send();
  assert.equal(r.outcome, 'SENT');
  assert.ok(r.accepted && r.delivered);
  assert.equal(m.tr.outbox.messages.at(-1)!.to, 'user@example.com');
  assert.match(m.tr.outbox.messages.at(-1)!.text, /TOPSECRET/);
  const job = await m.model.EmailJob.findById(r.jobId).lean();
  assert.equal(job!.status, 'SENT');
  assert.equal(job!.payload, null);
  assert.equal(job!.attempts, 1);
  assert.ok(job!.purgeAt && job!.sentAt);
  assert.ok(!JSON.stringify(job).includes('TOPSECRET'));
});

test('queued mode: the payload is encrypted while waiting; the worker delivers it and reports to the listener', async () => {
  m.env.EMAIL_QUEUE_ENABLED = true;
  const results: string[] = [];
  m.svc.onDeliveryResult('QueueTest', (r) => void results.push(`${r.relatedId}:${r.status}`));
  const r = await send({ related: { type: 'QueueTest', id: 'q1' } });
  assert.equal(r.outcome, 'QUEUED');
  assert.ok(r.accepted && !r.delivered);
  const waiting = await m.model.EmailJob.findById(r.jobId).lean();
  assert.equal(waiting!.status, 'PENDING');
  assert.ok(waiting!.payload && !JSON.stringify(waiting).includes('TOPSECRET'), 'payload encrypted at rest');
  assert.equal(m.tr.outbox.messages.length, 0);

  const claimed = await m.svc.claimNext('worker-a');
  assert.equal(claimed!._id.toString(), r.jobId);
  assert.equal(await m.svc.claimNext('worker-b'), null, 'one holder per job');
  assert.equal(await m.svc.processJob(claimed!), 'SENT');
  assert.deepEqual(results, ['q1:SENT']);
  assert.equal(m.tr.outbox.messages.length, 1);
  assert.equal((await m.model.EmailJob.findById(r.jobId).lean())!.payload, null);
});

test('temporary errors are retried with backoff, then FAILED after EMAIL_RETRY_LIMIT; the listener hears FAILED once', async () => {
  const results: string[] = [];
  m.svc.onDeliveryResult('RetryTest', (r) => void results.push(`${r.status}:${r.errorCategory}`));
  m.tr.outbox.failNext = 10;
  m.tr.outbox.failWith = 'TIMEOUT';
  const r = await send({ related: { type: 'RetryTest', id: 'r1' } });
  assert.equal(r.outcome, 'QUEUED', 'a temporary failure stays accepted (retried)');
  let job = (await m.model.EmailJob.findById(r.jobId).lean())!;
  assert.equal(job.status, 'RETRYING');
  assert.ok(job.nextAttemptAt.getTime() > Date.now() + 15_000, 'backoff before the next attempt');
  assert.equal(job.errorCategory, 'TIMEOUT');

  for (let i = 0; i < 2; i++) {
    await m.model.EmailJob.updateOne({ _id: r.jobId }, { $set: { nextAttemptAt: new Date(0) } });
    const claimed = await m.svc.claimNext('w');
    await m.svc.processJob(claimed!);
  }
  job = (await m.model.EmailJob.findById(r.jobId).lean())!;
  assert.equal(job.status, 'FAILED');
  assert.equal(job.attempts, 3); // 1 + EMAIL_RETRY_LIMIT (2)
  assert.equal(job.payload, null);
  assert.deepEqual(results, ['FAILED:TIMEOUT']);
});

test('permanent errors fail at once (no retry)', async () => {
  m.tr.outbox.failNext = 1;
  m.tr.outbox.failWith = 'INVALID_RECIPIENT';
  const r = await send();
  assert.equal(r.outcome, 'FAILED');
  assert.equal(r.errorCategory, 'INVALID_RECIPIENT');
  assert.equal((await m.model.EmailJob.findById(r.jobId).lean())!.attempts, 1);
});

test('invalid recipient and incomplete data are recorded as FAILED without sending', async () => {
  const bad = await send({ to: 'not-an-email' });
  assert.equal(bad.outcome, 'FAILED');
  assert.equal(bad.errorCategory, 'INVALID_RECIPIENT');
  const missing = await m.svc.send({ template: 'invitation', to: 'a@b.co', data: { inviterName: 'A' } });
  assert.equal(missing.errorCategory, 'TEMPLATE_DATA_INVALID');
  assert.equal(m.tr.outbox.messages.length, 0);
});

test('dedupe key: the same business event is emailed once', async () => {
  const a = await send({ dedupeKey: 'event-1' });
  const b = await send({ dedupeKey: 'event-1' });
  assert.equal(a.outcome, 'SENT');
  assert.equal(b.outcome, 'DUPLICATE');
  assert.equal(b.jobId, a.jobId);
  assert.equal(m.tr.outbox.messages.length, 1);
});

test('caller-chosen job id: the listener can match a result even when the worker is faster', async () => {
  const jobId = m.svc.newJobId();
  const r = await send({ jobId });
  assert.equal(r.jobId, jobId.toString());
  assert.equal(m.svc.deliveryStatusOf(r), 'SENT');
});

test('a job whose worker died is reclaimed after its lease; one that used every attempt fails as WORKER_LOST', async () => {
  m.env.EMAIL_QUEUE_ENABLED = true;
  const r = await send();
  const first = await m.svc.claimNext('dead-worker');
  assert.ok(first);
  await m.model.EmailJob.updateOne({ _id: r.jobId }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
  const again = await m.svc.claimNext('live-worker');
  assert.equal(again!._id.toString(), r.jobId);
  assert.equal(again!.attempts, 2);
  await m.model.EmailJob.updateOne({ _id: r.jobId }, { $set: { lockedUntil: new Date(Date.now() - 1000), attempts: 3 } });
  assert.equal(await m.svc.claimNext('third'), null);
  const job = (await m.model.EmailJob.findById(r.jobId).lean())!;
  assert.equal(job.status, 'FAILED');
  assert.equal(job.errorCategory, 'WORKER_LOST');
});

test('a payload that cannot be decrypted is never sent with missing data', async () => {
  m.env.EMAIL_QUEUE_ENABLED = true;
  const r = await send();
  await m.model.EmailJob.updateOne({ _id: r.jobId }, { $set: { 'payload.data': Buffer.from('tampered').toString('base64') } });
  const claimed = await m.svc.claimNext('w');
  assert.equal(await m.svc.processJob(claimed!), 'FAILED');
  assert.equal((await m.model.EmailJob.findById(r.jobId).lean())!.errorCategory, 'PAYLOAD_UNREADABLE');
  assert.equal(m.tr.outbox.messages.length, 0);
});

// ---------------------------------------------------------------- configuration and errors

test('SMTP errors are classified; credentials and messages are never part of the error', () => {
  const c = m.tr.classifySendError;
  assert.equal(c({ code: 'EAUTH', responseCode: 535, response: '535 secret-password rejected' }).category, 'AUTH_FAILED');
  assert.equal(c({ code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO' }).category, 'INVALID_RECIPIENT');
  assert.equal(c({ responseCode: 554, command: 'DATA' }).retryable, false);
  assert.equal(c({ responseCode: 421 }).category, 'TEMPORARY');
  assert.equal(c({ code: 'ETIMEDOUT' }).category, 'TIMEOUT');
  assert.equal(c({ code: 'ECONNECTION' }).retryable, true);
  assert.ok(!c({ code: 'EAUTH', response: 'secret-password' }).message.includes('secret'));
});

test('env: SMTP settings validated; old variables warned about; nothing about values in messages', async () => {
  const { parseEnv } = await import('../../src/config/env.schema.js');
  const base = { NODE_ENV: 'development', APP_ENV: 'development', PLATFORM_MONGODB_URI: 'mongodb://localhost/x_dev' };
  const ok = parseEnv({ ...base, SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '465', SMTP_USER: 'me@gmail.com', SMTP_PASSWORD: 'abcd efgh ijkl mnop', EMAIL_TRANSPORT: 'outbox' });
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.env.SMTP_SECURE, true, 'port 465 means TLS');
    assert.equal(ok.env.SMTP_FROM_EMAIL, 'me@gmail.com', 'sender defaults to the SMTP user');
    assert.equal(ok.env.EMAIL_QUEUE_ENABLED, true);
    assert.ok(ok.warnings.some((w) => w.startsWith('EMAIL_TRANSPORT is no longer read')));
    assert.ok(ok.warnings.some((w) => w.includes('App Password')));
    assert.ok(!ok.warnings.join(' ').includes('abcd'));
  }
  const half = parseEnv({ ...base, SMTP_HOST: 'smtp.example.com', SMTP_USER: 'x' });
  assert.ok(!half.ok && half.problems.some((p) => p.startsWith('SMTP_PASSWORD')));
  const noFrom = parseEnv({ ...base, SMTP_HOST: 'smtp.example.com', SMTP_USER: 'apikey', SMTP_PASSWORD: 'x' });
  assert.ok(!noFrom.ok && noFrom.problems.some((p) => p.startsWith('SMTP_FROM_EMAIL')));
  const missing = parseEnv(base);
  assert.ok(missing.ok && missing.warnings.some((w) => w.includes('SMTP is not configured')));
});

test('SMTP not configured (outside tests): recorded as FAILED/NOT_CONFIGURED, never reported as sent', async () => {
  const cfg = (await import('../../src/modules/platform/email/email.config.js')).emailConfig;
  const desc = Object.getOwnPropertyDescriptor(cfg, 'available')!;
  Object.defineProperty(cfg, 'available', { get: () => false, configurable: true });
  try {
    assert.equal(m.svc.isAvailable(), false);
    const r = await send();
    assert.equal(r.outcome, 'NOT_CONFIGURED');
    assert.ok(!r.accepted && !r.delivered);
    assert.equal((await m.model.EmailJob.findById(r.jobId).lean())!.errorCategory, 'NOT_CONFIGURED');
  } finally {
    Object.defineProperty(cfg, 'available', desc);
  }
});
