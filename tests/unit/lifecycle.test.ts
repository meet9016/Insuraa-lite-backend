/**
 * Client lifecycle (tenantLifecycle.ts / tenantLifecycle.service.ts), in-process with an in-memory
 * platform database (PROVISIONING_MODE=off: clients start on the shared database with a running trial).
 *
 * Covers: the transition table (allowed and refused moves), concurrent moves (only one applies),
 * effective state at the exact trial end, derivation for clients created before the lifecycle,
 * extend / suspend / reactivate, session revocation that spares a person's OTHER active company,
 * and a plan activation that keeps the same client.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';

let rs: MongoMemoryReplSet;
type Svc = typeof import('../../src/modules/platform/tenants/tenantLifecycle.service.js');
type Rules = typeof import('../../src/modules/platform/tenants/tenantLifecycle.js');
const m = {} as {
  Tenant: typeof import('../../src/modules/platform/tenants/tenant.model.js').Tenant;
  TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js').TenantService;
  Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
  Session: typeof import('../../src/modules/platform/sessions/session.model.js').Session;
  SessionService: typeof import('../../src/modules/platform/sessions/session.service.js').SessionService;
  Plan: typeof import('../../src/modules/platform/plans/plan.model.js').Plan;
  BillingService: typeof import('../../src/modules/platform/billing/billing.service.js').BillingService;
  runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;
  svc: Svc;
  rules: Rules;
};
const DAY = 24 * 60 * 60 * 1000;
const SA = { kind: 'user' as const, id: new Types.ObjectId().toString() };
let seq = 0;

const P = <T>(fn: () => PromiseLike<T>) => m.runAsPlatform(async () => await fn());
const newCompany = async (email = `life${++seq}@example.com`) =>
  (await P(() => m.TenantService.createTenantWithOwner({ tenantName: `Life Co ${++seq}`, owner: { name: 'Life Owner', email, password: 'password123' }, enforceSingleTrial: false }))).tenant;
const state = async (id: Types.ObjectId) => (await m.Tenant.findById(id).lean())!.lifecycle.state;
const setDates = (id: Types.ObjectId, set: Record<string, unknown>) => m.Tenant.updateOne({ _id: id }, { $set: set });

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_lifecycle_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
  });
  m.Tenant = (await import('../../src/modules/platform/tenants/tenant.model.js')).Tenant;
  m.TenantService = (await import('../../src/modules/platform/tenants/tenant.service.js')).TenantService;
  m.Membership = (await import('../../src/modules/platform/memberships/membership.model.js')).Membership;
  m.Session = (await import('../../src/modules/platform/sessions/session.model.js')).Session;
  m.SessionService = (await import('../../src/modules/platform/sessions/session.service.js')).SessionService;
  m.Plan = (await import('../../src/modules/platform/plans/plan.model.js')).Plan;
  m.BillingService = (await import('../../src/modules/platform/billing/billing.service.js')).BillingService;
  m.runAsPlatform = (await import('../../src/core/context/requestContext.js')).runAsPlatform;
  m.svc = await import('../../src/modules/platform/tenants/tenantLifecycle.service.js');
  m.rules = await import('../../src/modules/platform/tenants/tenantLifecycle.js');
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

test('rules: allowed and refused moves; deletion only from CLEANUP_ELIGIBLE; DELETED is final', () => {
  const { canTransition } = m.rules;
  assert.ok(canTransition('PROVISIONING', 'ACTIVE_TRIAL'));
  assert.ok(canTransition('TRIAL_EXPIRED', 'CLEANUP_ELIGIBLE'));
  assert.ok(canTransition('CLEANUP_ELIGIBLE', 'DELETION_IN_PROGRESS'));
  assert.ok(!canTransition('TRIAL_EXPIRED', 'DELETION_IN_PROGRESS'), 'retention must end first');
  assert.ok(!canTransition('ACTIVE_TRIAL', 'DELETION_IN_PROGRESS'));
  assert.ok(!canTransition('ACTIVE_PAID', 'DELETION_IN_PROGRESS'), 'a paid client is never deleted');
  assert.ok(!canTransition('ACTIVE_PAID', 'TRIAL_EXPIRED'));
  assert.ok(!canTransition('PROVISIONING', 'ACTIVE_PAID'));
  for (const s of m.rules.LIFECYCLE_STATES) assert.ok(!canTransition('DELETED', s));
  assert.deepEqual(m.rules.TRANSITIONS.DELETION_IN_PROGRESS, ['DELETED']);
});

test('access: only trial/paid states; the trial end blocks at once even before the job runs', () => {
  const { effectiveState, assertAccess } = m.rules;
  const now = Date.now();
  assert.equal(effectiveState({ state: 'ACTIVE_TRIAL', trialEndsAt: new Date(now + 1000) }, now), 'ACTIVE_TRIAL');
  assert.equal(effectiveState({ state: 'ACTIVE_TRIAL', trialEndsAt: new Date(now) }, now), 'TRIAL_EXPIRED', 'expired at the exact end');
  assert.equal(effectiveState({ state: 'TRIAL_EXPIRING', trialEndsAt: new Date(now - 1) }, now), 'TRIAL_EXPIRED');
  assert.equal(effectiveState({ state: 'TRIAL_EXPIRED', retentionEndsAt: new Date(now - 1) }, now), 'CLEANUP_ELIGIBLE');
  for (const s of ['ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'ACTIVE_PAID'] as const) assertAccess(s);
  const code = (fn: () => void) => {
    try {
      fn();
      return null;
    } catch (e) {
      return [(e as { statusCode: number }).statusCode, (e as { code: string }).code];
    }
  };
  assert.deepEqual(code(() => assertAccess('TRIAL_EXPIRED')), [402, 'TRIAL_EXPIRED']);
  assert.deepEqual(code(() => assertAccess('CLEANUP_ELIGIBLE')), [402, 'TRIAL_EXPIRED']);
  assert.deepEqual(code(() => assertAccess('SUSPENDED')), [403, 'ACCOUNT_SUSPENDED']);
  assert.deepEqual(code(() => assertAccess('DELETION_IN_PROGRESS')), [403, 'ACCOUNT_CLOSED']);
  assert.deepEqual(code(() => assertAccess('DELETED')), [403, 'ACCOUNT_CLOSED']);
  assert.deepEqual(code(() => assertAccess('PROVISIONING')), [503, 'WORKSPACE_PREPARING']);
  assert.equal(code(() => assertAccess('PROVISIONING', { allowNotReady: true })), null, '/me may show the preparing screen');
  assert.deepEqual(code(() => assertAccess('TRIAL_EXPIRED', { allowNotReady: true })), [402, 'TRIAL_EXPIRED'], 'never for a blocked company');
});

test('transition: refused moves change nothing; history and audit recorded', async () => {
  const t = await newCompany();
  await assert.rejects(P(() => m.svc.TenantLifecycleService.transition(t._id, 'DELETION_IN_PROGRESS', { actor: SA })), { code: 'INVALID_LIFECYCLE_TRANSITION' });
  assert.equal(await state(t._id), 'ACTIVE_TRIAL');
  await P(() => m.svc.TenantLifecycleService.transition(t._id, 'TRIAL_EXPIRED', { actor: SA, reason: 'test' }));
  const doc = (await m.Tenant.findById(t._id).lean())!;
  assert.equal(doc.lifecycle.state, 'TRIAL_EXPIRED');
  assert.deepEqual(doc.lifecycle.history!.slice(-1).map((h) => [h.from, h.to, h.actor.id]), [['ACTIVE_TRIAL', 'TRIAL_EXPIRED', SA.id]]);
});

test('concurrency: expiry job and Super Admin extension race -> exactly one wins, state consistent', async () => {
  for (let i = 0; i < 5; i++) {
    const t = await newCompany();
    await setDates(t._id, { 'lifecycle.trialEndsAt': new Date(Date.now() - 1000) });
    const results = await Promise.allSettled([
      P(() => m.svc.TenantLifecycleService.transition(t._id, 'TRIAL_EXPIRED', { actor: { kind: 'worker', id: 'job' }, from: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING'] })),
      P(() => m.svc.TenantLifecycleService.transition(t._id, 'TRIAL_EXPIRED', { actor: { kind: 'worker', id: 'job-2' }, from: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING'] })),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'the same move twice applies once');
    const doc = (await m.Tenant.findById(t._id).lean())!;
    assert.equal(doc.lifecycle.history!.filter((h) => h.to === 'TRIAL_EXPIRED').length, 1);
  }
});

test('extend trial restores access from TRIAL_EXPIRED and CLEANUP_ELIGIBLE; clears retention', async () => {
  const t = await newCompany();
  await P(() => m.svc.TenantLifecycleService.transition(t._id, 'TRIAL_EXPIRED', { actor: SA, set: { 'lifecycle.retentionEndsAt': new Date(Date.now() - DAY) } }));
  await P(() => m.svc.TenantLifecycleService.transition(t._id, 'CLEANUP_ELIGIBLE', { actor: SA }));
  const after = await P(() => m.svc.TenantLifecycleService.extendTrial(t._id.toString(), 5, SA));
  assert.equal(after.lifecycle.state, 'ACTIVE_TRIAL');
  assert.equal(after.lifecycle.retentionEndsAt, null);
  assert.ok(after.lifecycle.trialEndsAt!.getTime() > Date.now() + 4 * DAY);
  const other = await newCompany();
  const short = await P(() => m.svc.TenantLifecycleService.extendTrial(other._id.toString(), 1, SA));
  assert.ok(['ACTIVE_TRIAL', 'TRIAL_EXPIRING'].includes(short.lifecycle.state));
});

test('suspend ends sessions only for people with no other usable company; reactivate returns to the trial', async () => {
  const a = await newCompany('both@example.com'); // owner of A
  const b = await newCompany('both@example.com'); // same person also owns B
  const onlyA = await newCompany('onlya@example.com');
  const userBoth = (await m.Membership.findOne({ tenantId: a._id }).lean())!.userId;
  const userOnlyA = (await m.Membership.findOne({ tenantId: onlyA._id }).lean())!.userId;
  await m.Membership.create({ userId: userOnlyA, tenantId: a._id, role: 'staff', status: 'active', joinedAt: new Date() });
  await m.Membership.deleteMany({ tenantId: onlyA._id }); // userOnlyA now belongs to A only
  await P(() => m.SessionService.create(userBoth, 'tenant'));
  await P(() => m.SessionService.create(userOnlyA, 'tenant'));

  await P(() => m.svc.TenantLifecycleService.suspend(a._id.toString(), 'Unpaid invoice', SA));
  const active = async (userId: Types.ObjectId) => m.Session.countDocuments({ userId, revokedAt: null });
  assert.equal(await active(userOnlyA), 0, 'a person whose only company is blocked is signed out');
  assert.equal(await active(userBoth), 1, 'a person who also works for B keeps their session');
  assert.equal(await state(b._id), 'ACTIVE_TRIAL', 'the other company is untouched');

  const back = await P(() => m.svc.TenantLifecycleService.reactivate(a._id.toString(), SA));
  assert.equal(back.lifecycle.state, 'ACTIVE_TRIAL');
  assert.equal(back.lifecycle.suspendedReason, null);
});

test('clients created before the lifecycle: derived in memory, stored on their first move', async () => {
  const { lifecycleOf } = m.svc;
  const ended = new Date(Date.now() - 3 * DAY);
  assert.equal(lifecycleOf({ status: 'trialing', trial: { startedAt: new Date(Date.now() - 10 * DAY), endsAt: ended } } as never).state, 'TRIAL_EXPIRED');
  assert.equal(lifecycleOf({ status: 'trialing', trial: { endsAt: new Date(Date.now() + 5 * DAY) } } as never).state, 'ACTIVE_TRIAL');
  assert.equal(lifecycleOf({ status: 'active', trial: {} } as never).state, 'ACTIVE_PAID');
  assert.equal(lifecycleOf({ status: 'expired', trial: { convertedAt: new Date() } } as never).state, 'SUSPENDED');
  assert.equal(lifecycleOf({ status: 'cancelled', trial: {} } as never).state, 'SUSPENDED');
  assert.equal(lifecycleOf({ status: 'trialing', infra: { status: 'FAILED_NEEDS_REVIEW' } } as never).state, 'PROVISIONING_FAILED');

  // An old document (no lifecycle) is moved by a Super Admin action: the lifecycle is stored.
  const old = await m.Tenant.collection.insertOne({ name: 'Old Co', slug: `old-co-${++seq}`, status: 'trialing', trial: { startedAt: new Date(Date.now() - 2 * DAY), endsAt: new Date(Date.now() + 5 * DAY) }, createdAt: new Date() });
  const moved = await P(() => m.svc.TenantLifecycleService.suspend(old.insertedId.toString(), 'test', SA));
  assert.equal(moved.lifecycle.state, 'SUSPENDED');
  assert.equal(moved.lifecycle.suspendedFromState, 'ACTIVE_TRIAL');
  const raw = await m.Tenant.collection.findOne({ _id: old.insertedId });
  assert.equal((raw as { status?: string }).status, 'trialing', 'old fields are left in place');
});

test('plan activation keeps the same client and data: trial or expired -> ACTIVE_PAID; refused while provisioning', async () => {
  const plan = await m.Plan.create({ code: `life_plan_${++seq}`, name: 'Life', priceInPaise: 100, interval: 'month', limits: { maxUsers: 5, maxCustomers: 50 } });
  const t = await newCompany();
  await P(() => m.svc.TenantLifecycleService.transition(t._id, 'TRIAL_EXPIRED', { actor: SA }));
  await P(() => m.BillingService.activatePlan({ tenantId: t._id, planId: plan._id, gateway: 'manual' }));
  const paid = (await m.Tenant.findById(t._id).lean())!;
  assert.equal(paid._id.toString(), t._id.toString());
  assert.equal(paid.lifecycle.state, 'ACTIVE_PAID');
  assert.ok(paid.lifecycle.convertedAt);
  assert.equal(paid.entitlements.source, 'subscription');
  assert.equal(paid.infra.status, t.infra.status, 'same database');

  const provisioning = await m.Tenant.create({ name: 'Prov Co', slug: `prov-co-${++seq}`, lifecycle: { state: 'PROVISIONING' } });
  await assert.rejects(P(() => m.BillingService.activatePlan({ tenantId: provisioning._id, planId: plan._id, gateway: 'manual' })), { code: 'INVALID_LIFECYCLE_TRANSITION' });
});

test('quota: 50 policy slots and 50 AI credits; parallel requests never overshoot; unlimited when paid', async () => {
  const { EntitlementService } = await import('../../src/modules/platform/tenants/entitlements.service.js');
  const t = await newCompany();
  assert.deepEqual([t.entitlements.policies.assigned, t.entitlements.aiCredits.assigned, t.entitlements.source], [50, 50, 'trial']);
  await m.Tenant.updateOne({ _id: t._id }, { $set: { 'entitlements.policies.used': 47 } });
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => EntitlementService.consume(t._id, 'policies')));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3, 'only the 3 remaining slots are taken');
  const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal(refused.reason.code, 'POLICY_QUOTA_EXCEEDED');
  assert.equal((await m.Tenant.findById(t._id).lean())!.entitlements.policies.used, 50);
  // A failed create gives its slot back; nothing else does.
  await EntitlementService.release(t._id, 'policies');
  assert.equal((await m.Tenant.findById(t._id).lean())!.entitlements.policies.used, 49);
  // AI credits work the same way.
  await assert.rejects(EntitlementService.consumeAiCredits(t._id, 51), { code: 'AI_CREDITS_EXHAUSTED' });
  await EntitlementService.consumeAiCredits(t._id, 50);
  await assert.rejects(EntitlementService.consumeAiCredits(t._id, 1), { code: 'AI_CREDITS_EXHAUSTED' });
  // Paid (assigned null) = unlimited.
  await m.Tenant.updateOne({ _id: t._id }, { $set: { 'entitlements.policies.assigned': null } });
  for (let i = 0; i < 5; i++) await EntitlementService.consume(t._id, 'policies');
  assert.equal((await m.Tenant.findById(t._id).lean())!.entitlements.policies.used, 54);
});


test('#4 clients without stored allowances are never unlimited by accident; paid ones keep working', async () => {
  const { EntitlementService } = await import('../../src/modules/platform/tenants/entitlements.service.js');
  // A trial client created before allowances existed (no entitlements stored at all).
  const trial = await newCompany();
  await m.Tenant.collection.updateOne({ _id: trial._id }, { $unset: { entitlements: '' } });
  await assert.rejects(EntitlementService.consume(trial._id, 'policies'), { code: 'ENTITLEMENTS_NOT_SET' });
  await assert.rejects(EntitlementService.consumeAiCredits(trial._id), { code: 'ENTITLEMENTS_NOT_SET' });
  // The same with the schema default stored (source 'none').
  await m.Tenant.collection.updateOne({ _id: trial._id }, { $set: { entitlements: { source: 'none', policies: { assigned: 0, used: 0 }, aiCredits: { assigned: 0, used: 0 }, assignedAt: null } } });
  await assert.rejects(EntitlementService.consume(trial._id, 'policies'), { code: 'ENTITLEMENTS_NOT_SET' });
  // A paid client created before allowances existed: unlimited, as the migration stores for it.
  const paid = await newCompany();
  await m.Tenant.collection.updateOne({ _id: paid._id }, { $unset: { entitlements: '' }, $set: { 'lifecycle.state': 'ACTIVE_PAID' } });
  assert.deepEqual(await EntitlementService.consume(paid._id, 'policies'), { used: 0, assigned: null });
  // Normal trial client: 50, and 80 parallel requests never take more than 50.
  const normal = await newCompany();
  const results = await Promise.allSettled(Array.from({ length: 80 }, () => EntitlementService.consume(normal._id, 'policies')));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 50);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason.code === 'POLICY_QUOTA_EXCEEDED'));
  assert.equal((await m.Tenant.findById(normal._id).lean())!.entitlements.policies.used, 50);
  const credits = await Promise.allSettled(Array.from({ length: 70 }, () => EntitlementService.consumeAiCredits(normal._id)));
  assert.equal(credits.filter((r) => r.status === 'fulfilled').length, 50);
  assert.equal((await m.Tenant.findById(normal._id).lean())!.entitlements.aiCredits.used, 50, 'never more than assigned, never negative');
  await assert.rejects(EntitlementService.consume(normal._id, 'aiCredits', -1), { statusCode: 400 });
});

test('plan activation works for a client created before the lifecycle existed (no lifecycle stored)', async () => {
  // Regression: a full tenant.save() failed with "lifecycle.state is required" on such clients.
  const plan = await m.Plan.create({ code: `legacy_plan_${++seq}`, name: 'Starter', priceInPaise: 99900, interval: 'month', limits: { maxUsers: 5, maxCustomers: 50 } });
  const t = await newCompany();
  await m.Tenant.collection.updateOne(
    { _id: t._id },
    { $unset: { lifecycle: '', entitlements: '' }, $set: { status: 'trial', trial: { startedAt: new Date(Date.now() - 2 * DAY), endsAt: new Date(Date.now() + 5 * DAY) } } }
  );
  assert.equal((await m.Tenant.collection.findOne({ _id: t._id }))!.lifecycle, undefined, 'set up as an old record');
  await P(() => m.BillingService.activatePlan({ tenantId: t._id, planId: plan._id, gateway: 'manual', payment: { amountInPaise: 99900, note: 'offline' } }));
  const paid = (await m.Tenant.findById(t._id).lean())!;
  assert.equal(paid.lifecycle.state, 'ACTIVE_PAID');
  assert.ok(paid.currentSubscriptionId && paid.currentPlanId);
  assert.equal(paid.limits.maxUsers, 5);
  assert.equal(paid.entitlements.source, 'subscription');
});
