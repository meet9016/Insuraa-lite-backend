/**
 * Self-service registration (registration.service.ts) end to end in-process: verification, the
 * same 10-step provisioning as Super Admin clients (mock Atlas, real auth-enabled mongods), trial
 * start with quotas, duplicates and races, and provider failures. Never calls real Atlas, real
 * SMS/GST providers or the internet (the pincode lookup is replaced).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { MockAtlas } from '../support/mockAtlasServer.js';

const ORG = 'ab'.repeat(12);
const CLIENT_ID = 'mdb_sa_id_registrationtest';
const SECRET = 'registration-test-secret-123';
let rs: MongoMemoryReplSet;
let mock: MockAtlas;
const m = {} as {
  Reg: typeof import('../../src/modules/platform/registrations/registration.service.js');
  Registration: typeof import('../../src/modules/platform/registrations/registration.model.js').Registration;
  AuthService: typeof import('../../src/modules/auth/auth.service.js').AuthService;
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js').TenantService;
  User: typeof import('../../src/modules/platform/users/user.model.js').User;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  ProvisioningJob: typeof import('../../src/modules/platform/atlas/provisioningJob.model.js').ProvisioningJob;
  ProvisioningService: typeof import('../../src/modules/platform/atlas/provisioning.service.js').ProvisioningService;
  ProvisioningWorker: typeof import('../../src/jobs/provisioning.worker.js').ProvisioningWorker;
  tenantConnections: typeof import('../../src/core/db/tenantConnections.js').tenantConnections;
  outbox: typeof import('../../src/modules/platform/email/email.service.js').outbox;
  sms: typeof import('../../src/modules/platform/integrations/sms.service.js');
  gst: typeof import('../../src/modules/platform/integrations/gst.service.js');
  pin: typeof import('../../src/modules/platform/integrations/pincode.service.js');
  ensureEnvOrganization: typeof import('../../src/modules/platform/atlas/atlasClientFactory.js').ensureEnvOrganization;
  runLifecycleJob: typeof import('../../src/jobs/lifecycle.job.js').runLifecycleJob;
  AuditLog: typeof import('../../src/modules/platform/audit/auditLog.model.js').AuditLog;
};
let seq = 0;

/** A GSTIN with a correct check digit (state 27, the given PAN, entity 1, 'Z'). */
const validGstin = (pan: string) => {
  const body = `27${pan}1Z`;
  return body + m.gst.gstinCheckDigit(body);
};
const details = (over: Record<string, unknown> = {}) => {
  seq++;
  return {
    fullName: 'Reg Admin',
    email: `reg${seq}@example.com`,
    password: 'Reg-pass-123',
    companyName: `Reg Co ${seq}`,
    phone: `98${String(10_000_000 + seq).slice(-8)}`,
    address: { line1: '12 MG Road', pincode: '400001', city: 'Mumbai', state: 'Maharashtra' },
    ...over,
  };
};
const lastEmailToken = (to: string) => {
  const msg = [...m.outbox.messages].reverse().find((x) => x.to === to && x.template === 'email_verification');
  return decodeURIComponent(msg!.text.match(/token=([^\s&]+)/)![1]);
};
const lastTemplate = (to: string) => [...m.outbox.messages].reverse().find((x) => x.to === to)?.template;
const lastOtp = (phone: string) => [...m.sms.smsOutbox.messages].reverse().find((x) => x.to === `+91${phone}`)!.text.match(/\b(\d{6})\b/)![1];

/** Starts and fully verifies a registration; returns its token. */
const verified = async (input = details()) => {
  const start = await m.Reg.RegistrationService.start(input as never);
  await m.Reg.RegistrationService.verifyEmail(lastEmailToken(input.email as string));
  await m.Reg.RegistrationService.verifyPhone(start.registrationToken, lastOtp(input.phone as string));
  return { token: start.registrationToken, input };
};
const drain = async (tenantId: Types.ObjectId, timeoutMs = 60_000) => {
  const w = new m.ProvisioningWorker();
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await w.tick();
    if (!(await m.ProvisioningJob.exists({ tenantId, status: { $in: ['PENDING', 'PROVISIONING', 'WAITING_CAPACITY'] } }))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('provisioning did not finish');
};

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mock = new MockAtlas({ clientId: CLIENT_ID, clientSecret: SECRET, orgIds: [ORG], clusterReadyAfterPolls: 2 });
  mock.byNameUnknownAs401 = true;
  const url = await mock.start();
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_registration_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'mock',
    ATLAS_API_BASE_URL: url,
    ATLAS_ORG_ID: ORG,
    ATLAS_SERVICE_ACCOUNT_CLIENT_ID: CLIENT_ID,
    ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET: SECRET,
    ATLAS_TENANT_ACCESS_CIDRS: '127.0.0.1/32',
    PROVISIONING_WORKER_INTERVAL_MS: '200',
    PROVISIONING_RETRY_BASE_MS: '50',
    ATLAS_HTTP_TIMEOUT_MS: '3000',
    EMAIL_TRANSPORT: 'outbox',
  });
  m.Reg = await import('../../src/modules/platform/registrations/registration.service.js');
  m.Registration = (await import('../../src/modules/platform/registrations/registration.model.js')).Registration;
  m.AuthService = (await import('../../src/modules/auth/auth.service.js')).AuthService;
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.TenantService = (await import('../../src/modules/platform/tenants/tenant.service.js')).TenantService;
  m.User = (await import('../../src/modules/platform/users/user.model.js')).User;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.ProvisioningJob = (await import('../../src/modules/platform/atlas/provisioningJob.model.js')).ProvisioningJob;
  m.ProvisioningService = (await import('../../src/modules/platform/atlas/provisioning.service.js')).ProvisioningService;
  m.ProvisioningWorker = (await import('../../src/jobs/provisioning.worker.js')).ProvisioningWorker;
  m.tenantConnections = (await import('../../src/core/db/tenantConnections.js')).tenantConnections;
  m.outbox = (await import('../../src/modules/platform/email/email.service.js')).outbox;
  m.sms = await import('../../src/modules/platform/integrations/sms.service.js');
  m.gst = await import('../../src/modules/platform/integrations/gst.service.js');
  m.pin = await import('../../src/modules/platform/integrations/pincode.service.js');
  m.ensureEnvOrganization = (await import('../../src/modules/platform/atlas/atlasClientFactory.js')).ensureEnvOrganization;
  m.runLifecycleJob = (await import('../../src/jobs/lifecycle.job.js')).runLifecycleJob;
  m.AuditLog = (await import('../../src/modules/platform/audit/auditLog.model.js')).AuditLog;
  // Never call the internet: a fixed pincode table.
  m.pin.setPincodeLookup(async (pin) => {
    if (pin === '400001') return { pincode: pin, city: 'Mumbai', state: 'Maharashtra', country: 'India', places: [{ name: 'Fort', district: 'Mumbai', state: 'Maharashtra' }] };
    if (pin === '560001') return 'unavailable';
    return 'not_found';
  });
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  await m.ensureEnvOrganization();
});

after(async () => {
  await m.tenantConnections.closeAll();
  await mongoose.disconnect();
  await mock.stop();
  await rs.stop({ doCleanup: true, force: true });
});

test('registration -> verify email + SMS -> company and Admin -> same 10-step provisioning -> 7-day trial with 50/50', async () => {
  const projectsBefore = mock.projects.size;
  const input = details({ gstNumber: undefined });
  const start = await m.Reg.RegistrationService.start(input as never);
  assert.match(start.phone, /\*{6}\d{4}/);
  assert.equal(await m.User.countDocuments({ email: input.email }), 0, 'no account before verification');
  assert.equal(mock.projects.size, projectsBefore, 'no Atlas resources before verification');
  await assert.rejects(m.Reg.RegistrationService.complete(start.registrationToken), { code: 'VERIFICATION_REQUIRED' });

  await m.Reg.RegistrationService.verifyEmail(lastEmailToken(input.email));
  await assert.rejects(m.Reg.RegistrationService.complete(start.registrationToken), { code: 'VERIFICATION_REQUIRED' }, 'phone still missing');
  await m.Reg.RegistrationService.verifyPhone(start.registrationToken, lastOtp(input.phone));

  const { result, refreshToken } = await m.AuthService.completeRegistration(start.registrationToken, { ip: '127.0.0.1' });
  assert.ok(refreshToken && result.tokens.accessToken, 'the Admin is signed in');
  assert.equal(result.role, 'owner');
  assert.equal(result.tenant.lifecycleState, 'PROVISIONING', 'workspace being prepared');
  const tenantId = new Types.ObjectId(result.tenant.id);
  const tenant = (await m.Tenant.findById(tenantId).lean())!;
  assert.equal(tenant.origin, 'registration');
  assert.equal(tenant.contact.address?.pincode, '400001');
  assert.equal(tenant.contact.phone, input.phone);
  assert.ok(await m.Membership.exists({ tenantId, role: 'owner', status: 'active' }));

  await drain(tenantId);
  const ready = (await m.Tenant.findById(tenantId).lean())!;
  assert.equal(ready.infra.status, 'READY');
  assert.equal(ready.lifecycle.state, 'ACTIVE_TRIAL');
  assert.equal(Math.round((ready.lifecycle.trialEndsAt!.getTime() - ready.lifecycle.trialStartedAt!.getTime()) / 86_400_000), 7);
  assert.deepEqual([ready.entitlements.policies.assigned, ready.entitlements.aiCredits.assigned], [50, 50]);
  assert.equal(mock.projects.size, projectsBefore + 1, 'exactly one Atlas project');
  const project = [...mock.projects.values()].find((p) => p.name === `insuraa-test-${tenantId}`);
  assert.ok(project && project.tags.some((t) => t.key === 'insuraaTenant' && t.value === tenantId.toString()));
  // Visible to the Super Admin like any other client.
  const listed = await m.TenantService.list({ page: 1, limit: 50 } as never);
  assert.ok(listed.tenants.some((t) => t._id.toString() === tenantId.toString() && t.lifecycleState === 'ACTIVE_TRIAL'));
  // The registration can't be completed again.
  await assert.rejects(m.Reg.RegistrationService.complete(start.registrationToken), { code: 'REGISTRATION_NOT_FOUND' });
});

test('SMS code: wrong codes are counted and lock after 5; a resend gives a new code; cooldown applies', async () => {
  const input = details();
  const { registrationToken } = await m.Reg.RegistrationService.start(input as never);
  const good = lastOtp(input.phone);
  const bad = good === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) await assert.rejects(m.Reg.RegistrationService.verifyPhone(registrationToken, bad), { code: 'OTP_INVALID' });
  await assert.rejects(m.Reg.RegistrationService.verifyPhone(registrationToken, good), { code: 'OTP_LOCKED' }, 'even the right code is refused once locked');
  await assert.rejects(m.Reg.RegistrationService.resend(registrationToken, 'sms'), { code: 'RESEND_TOO_SOON' });
  await m.Registration.updateMany({ phone: input.phone }, { $set: { 'phoneVerification.lastSentAt': new Date(Date.now() - 60_000) } });
  await m.Reg.RegistrationService.resend(registrationToken, 'sms');
  const fresh = lastOtp(input.phone);
  const status = await m.Reg.RegistrationService.verifyPhone(registrationToken, fresh);
  assert.equal(status.phoneVerified, true);
  // Expired code.
  const other = details();
  const r2 = await m.Reg.RegistrationService.start(other as never);
  await m.Registration.updateMany({ phone: other.phone }, { $set: { 'phoneVerification.codeExpiresAt': new Date(Date.now() - 1) } });
  await assert.rejects(m.Reg.RegistrationService.verifyPhone(r2.registrationToken, lastOtp(other.phone)), { code: 'OTP_EXPIRED' });
});

test('duplicates: email that used a trial, phone, GST; completing twice; a parallel race creates one company', async () => {
  // GST checks (dev-accept: format + check digit).
  const gstin = validGstin('AAPFU0939F');
  assert.ok(m.gst.isValidGstin(gstin));
  await assert.rejects(m.Reg.RegistrationService.start(details({ gstNumber: gstin.slice(0, 14) + (gstin[14] === 'A' ? 'B' : 'A') }) as never), { code: 'GST_INVALID' });
  const first = await verified(details({ gstNumber: gstin }));
  const done = await m.AuthService.completeRegistration(first.token, {});
  await drain(new Types.ObjectId(done.result.tenant.id));

  // Test change (audit fix #8): start() no longer says that this email already used its trial (that
  // revealed accounts). It answers like any registration; the email address gets a notice instead of
  // a confirmation link, and the registration can never be completed.
  const again = await m.Reg.RegistrationService.start(details({ email: first.input.email, password: first.input.password, phone: '9000000099' }) as never);
  assert.equal(lastTemplate(first.input.email as string), 'registration_notice');
  await assert.rejects(m.Reg.RegistrationService.complete(again.registrationToken), { code: 'VERIFICATION_REQUIRED' });
  await assert.rejects(m.Reg.RegistrationService.start(details({ phone: first.input.phone }) as never), { code: 'PHONE_ALREADY_REGISTERED' });
  await assert.rejects(m.Reg.RegistrationService.start(details({ gstNumber: gstin }) as never), { code: 'GST_ALREADY_REGISTERED' });

  // Two different people finishing with the same phone at the same moment: only one company.
  const phone = '9123456780';
  const a = await verified(details({ phone }));
  // The second start would cancel the first (same phone), so create the competitor directly as verified.
  const b = await verified(details({ phone: '9123456781' }));
  await m.Registration.updateOne({ tokenHash: crypto.createHash('sha256').update(b.token).digest('hex') }, { $set: { phone } });
  const results = await Promise.allSettled([m.Reg.RegistrationService.complete(a.token), m.Reg.RegistrationService.complete(b.token)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one company per phone');
  assert.equal(await m.Tenant.countDocuments({ 'contact.phone': phone }), 1);
  const created = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ tenant: { _id: Types.ObjectId } }>;
  await m.ProvisioningService.requestProvisioning(created.value.tenant._id, { kind: 'system', id: `registration:${(await m.Registration.findOne({ tenantId: created.value.tenant._id }).lean())!._id}` });
  await drain(created.value.tenant._id);
});

test('address and providers: unknown pincode, wrong state, lookup unavailable, GST/SMS providers off', async () => {
  await assert.rejects(m.Reg.RegistrationService.start(details({ address: { line1: 'x road', pincode: '999999', city: 'X', state: 'Y' } }) as never), { code: 'PINCODE_INVALID' });
  await assert.rejects(m.Reg.RegistrationService.start(details({ address: { line1: 'x road', pincode: '400001', city: 'Pune', state: 'Karnataka' } }) as never), { code: 'PINCODE_STATE_MISMATCH' });
  // Lookup unreachable: the format check is enough, city/state as entered.
  const ok = await m.Reg.RegistrationService.start(details({ address: { line1: 'x road', pincode: '560001', city: 'Bengaluru', state: 'Karnataka' } }) as never);
  assert.ok(ok.registrationToken);

  m.gst.setGstVerifier({ name: 'disabled', available: false, verify: async () => ({ valid: false, formatOnly: false }) });
  await assert.rejects(m.Reg.RegistrationService.start(details({ gstNumber: validGstin('ABCDE1234F') }) as never), { code: 'GST_VERIFICATION_UNAVAILABLE' });
  assert.ok((await m.Reg.RegistrationService.start(details() as never)).registrationToken, 'without GST it still works');

  m.sms.setSmsTransport({ name: 'disabled', available: false, send: async () => undefined });
  try {
    await assert.rejects(m.Reg.RegistrationService.start(details() as never), { code: 'REGISTRATION_UNAVAILABLE' });
  } finally {
    m.sms.setSmsTransport(m.sms.smsOutbox);
  }
});

test('provisioning can be started only by a Super Admin or the company\'s own completed registration', async () => {
  const { token } = await verified();
  const { tenant, registrationId } = await m.Reg.RegistrationService.complete(token);
  const other = await verified();
  const otherDone = await m.Reg.RegistrationService.complete(other.token);
  const pending = await m.Reg.RegistrationService.start(details() as never);
  const pendingId = (await m.Registration.findOne({ tokenHash: crypto.createHash('sha256').update(pending.registrationToken).digest('hex') }).lean())!._id;
  for (const id of [otherDone.registrationId.toString(), pendingId.toString(), 'not-an-id']) {
    await assert.rejects(m.ProvisioningService.requestProvisioning(tenant._id, { kind: 'system', id: `registration:${id}` }), { code: 'PROVISIONING_NOT_ALLOWED' });
  }
  const { created } = await m.ProvisioningService.requestProvisioning(tenant._id, { kind: 'system', id: `registration:${registrationId}` });
  assert.equal(created, true);
  const again = await m.ProvisioningService.requestProvisioning(tenant._id, { kind: 'system', id: `registration:${registrationId}` });
  assert.equal(again.created, false, 'duplicate request opens no second job');
  await drain(tenant._id);
  await m.ProvisioningService.requestProvisioning(otherDone.tenant._id, { kind: 'system', id: `registration:${otherDone.registrationId}` });
  await drain(otherDone.tenant._id);
});


// ---------------------------------------------------------------------------------------------
// Audit fixes #6, #7, #8
// ---------------------------------------------------------------------------------------------

test('#8 the same answer for every email: no account discovery, no password testing', async () => {
  const existing = await m.User.create({ name: 'Has Account', email: `has${++seq}@example.com`, password: 'Real-pass-123' });
  const fresh = await m.Reg.RegistrationService.start(details() as never);
  const wrongPw = await m.Reg.RegistrationService.start(details({ email: existing.email, password: 'Wrong-pass-999' }) as never);
  const wrongPhone = (await m.Registration.findOne({ email: existing.email, status: 'PENDING' }).lean())!.phone;
  const shape = (r: Record<string, unknown>) => Object.entries(r).map(([k, v]) => `${k}:${v instanceof Date ? 'date' : typeof v}`).sort().join(',');
  assert.equal(shape(wrongPw), shape(fresh));
  for (const r of [fresh, wrongPw]) assert.ok(r.emailSent && r.smsSent && r.gstVerified === false);
  assert.equal(lastTemplate(existing.email), 'email_verification', 'the address owner gets the link');

  // The right password gives exactly the same kind of answer (the password is never checked here).
  const other = await m.User.create({ name: 'Other Account', email: `other${++seq}@example.com`, password: 'Real-pass-123' });
  const rightPw = await m.Reg.RegistrationService.start(details({ email: other.email, password: 'Real-pass-123' }) as never);
  assert.equal(shape(rightPw), shape(fresh));

  // A trial-used email and a Super Admin email: same answer; the address gets a notice, never a link.
  const used = await verified();
  const usedDone = await m.AuthService.completeRegistration(used.token, {});
  await drain(new Types.ObjectId(usedDone.result.tenant.id));
  const sa = await m.User.create({ name: 'SA', email: `sa${++seq}@example.com`, password: 'Sa-pass-1234', isSuperAdmin: true });
  for (const email of [used.input.email as string, sa.email]) {
    const r = await m.Reg.RegistrationService.start(details({ email }) as never);
    assert.equal(shape(r), shape(fresh));
    assert.equal(lastTemplate(email), 'registration_notice');
    await assert.rejects(m.Reg.RegistrationService.complete(r.registrationToken), { code: 'VERIFICATION_REQUIRED' });
  }

  // The owner of the existing account (who receives the link) can go on; the password typed in the
  // registration is NOT applied: the account keeps its own password.
  await m.Reg.RegistrationService.verifyEmail(lastEmailToken(existing.email));
  await m.Reg.RegistrationService.verifyPhone(wrongPw.registrationToken, lastOtp(wrongPhone));
  const done = await m.AuthService.completeRegistration(wrongPw.registrationToken, {});
  assert.equal(done.result.user._id.toString(), existing._id.toString(), 'the existing account owns the new company');
  await assert.rejects(m.AuthService.login({ email: existing.email, password: 'Wrong-pass-999' }, {}), { statusCode: 401 });
  assert.ok(await m.AuthService.login({ email: existing.email, password: 'Real-pass-123' }, {}), 'existing login unchanged');
  await drain(new Types.ObjectId(done.result.tenant.id));
});

test('#7 SMS/email limits per mobile number and per email address, whatever the IP or registration', async () => {
  const phone = '9555500001';
  const sent = () => m.sms.smsOutbox.messages.filter((x) => x.to === `+91${phone}`).length;
  const before = sent();
  // Five registrations for the same phone from five different IPs: allowed (5 per hour).
  for (let i = 0; i < 5; i++) await m.Reg.RegistrationService.start(details({ phone }) as never, { ip: `203.0.113.${i + 1}` });
  // The sixth, from yet another IP: refused, nothing sent.
  await assert.rejects(m.Reg.RegistrationService.start(details({ phone }) as never, { ip: '198.51.100.7' }), { code: 'VERIFICATION_LIMIT', statusCode: 429 });
  assert.equal(sent() - before, 5);

  // The same for one email address with different phones.
  const email = `limited${++seq}@example.com`;
  for (let i = 0; i < 5; i++) await m.Reg.RegistrationService.start(details({ email, phone: `95555${String(10000 + i)}` }) as never, { ip: `203.0.113.${20 + i}` });
  await assert.rejects(m.Reg.RegistrationService.start(details({ email, phone: '9555519999' }) as never), { code: 'VERIFICATION_LIMIT' });

  // Resends count too: per registration at most 5 sends (30 s apart), and across registrations the phone limit.
  const q = details({ phone: '9555520001' });
  const reg = await m.Reg.RegistrationService.start(q as never);
  const tokenHash = crypto.createHash('sha256').update(reg.registrationToken).digest('hex');
  const oldCode = lastOtp('9555520001');
  await assert.rejects(m.Reg.RegistrationService.resend(reg.registrationToken, 'sms'), { code: 'RESEND_TOO_SOON' });
  for (let i = 0; i < 4; i++) {
    await m.Registration.updateOne({ tokenHash }, { $set: { 'phoneVerification.lastSentAt': new Date(Date.now() - 60_000) } });
    await m.Reg.RegistrationService.resend(reg.registrationToken, 'sms');
  }
  await m.Registration.updateOne({ tokenHash }, { $set: { 'phoneVerification.lastSentAt': new Date(Date.now() - 60_000) } });
  await assert.rejects(m.Reg.RegistrationService.resend(reg.registrationToken, 'sms'), { code: 'RESEND_LIMIT' });
  await assert.rejects(m.Reg.RegistrationService.start(details({ phone: '9555520001' }) as never), { code: 'VERIFICATION_LIMIT' }, 'a new registration does not reset the phone limit');
  // A replaced code no longer works.
  if (oldCode !== lastOtp('9555520001')) await assert.rejects(m.Reg.RegistrationService.verifyPhone(reg.registrationToken, oldCode), { code: 'OTP_INVALID' });
});

test('#6 provisioning that fails to start right after registration is requested again; company never active meanwhile', async () => {
  const r = await verified();
  const original = m.ProvisioningService.requestProvisioning;
  m.ProvisioningService.requestProvisioning = async () => {
    throw new Error('simulated database hiccup');
  };
  let done;
  try {
    done = await m.AuthService.completeRegistration(r.token, {});
  } finally {
    m.ProvisioningService.requestProvisioning = original;
  }
  const id = new Types.ObjectId(done.result.tenant.id);
  assert.equal((await m.Tenant.findById(id).lean())!.lifecycle.state, 'PROVISIONING', 'registered, not active');
  assert.equal(await m.ProvisioningJob.countDocuments({ tenantId: id }), 0);
  assert.ok(await m.AuditLog.exists({ action: 'provisioning.request_failed', resourceId: id.toString() }));

  const later = new Date(Date.now() + 2 * 60_000);
  assert.ok((await m.runLifecycleJob(later)).provisioningRequested >= 1);
  assert.equal((await m.runLifecycleJob(later)).provisioningRequested, 0, 'no second job');
  await drain(id);
  assert.equal(await m.ProvisioningJob.countDocuments({ tenantId: id }), 1);
  assert.equal((await m.Tenant.findById(id).lean())!.lifecycle.state, 'ACTIVE_TRIAL');
});
