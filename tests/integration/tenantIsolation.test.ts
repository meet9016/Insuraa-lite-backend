/**
 * Integration tests for tenant isolation at the model layer and payment idempotency
 * (npm run test:integration).
 *
 * Uses its own in-memory MongoDB replica set, never the database in .env. Covers the query
 * paths of tenantScopePlugin that HTTP tests can't reach directly: insertMany, bulkWrite,
 * replaceOne, save without validation, aggregate, missing context, and duplicate
 * gateway payment events in BillingService.activatePlan.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';

let rs: MongoMemoryReplSet;

// Loaded after PLATFORM_MONGODB_URI is set, because config/env.ts reads it at import time.
let runWithContext: typeof import('../../src/core/context/requestContext.js').runWithContext;
let runAsPlatform: typeof import('../../src/core/context/requestContext.js').runAsPlatform;
let Customer: typeof import('../../src/modules/tenant/customers/customer.model.js').Customer;
let Plan: typeof import('../../src/modules/platform/plans/plan.model.js').Plan;
let Payment: typeof import('../../src/modules/platform/billing/payment.model.js').Payment;
let Subscription: typeof import('../../src/modules/platform/billing/subscription.model.js').Subscription;
let TenantService: typeof import('../../src/modules/platform/tenants/tenant.service.js').TenantService;
let BillingService: typeof import('../../src/modules/platform/billing/billing.service.js').BillingService;

const A = new Types.ObjectId();
const B = new Types.ObjectId();
const userId = new Types.ObjectId();
// Await INSIDE the context: a Mongoose query is lazy and runs when awaited, so returning it
// un-awaited would execute it after the context has ended.
const inA = <T>(fn: () => PromiseLike<T>) => runWithContext({ tenantId: A, userId }, async () => await fn());
const inB = <T>(fn: () => PromiseLike<T>) => runWithContext({ tenantId: B, userId }, async () => await fn());
const asPlatform = <T>(fn: () => PromiseLike<T>) => runAsPlatform(async () => await fn());
const row = (email: string, extra: Record<string, unknown> = {}) => ({ name: 'Test User', email, phone: '+91 9000000000', createdBy: userId, ...extra });

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.PLATFORM_MONGODB_URI = rs.getUri('insuraa_platform_integration_test');
  process.env.NODE_ENV = 'test';
  process.env.APP_ENV = 'test';
  ({ runWithContext, runAsPlatform } = await import('../../src/core/context/requestContext.js'));
  ({ Customer } = await import('../../src/modules/tenant/customers/customer.model.js'));
  ({ Plan } = await import('../../src/modules/platform/plans/plan.model.js'));
  ({ Payment } = await import('../../src/modules/platform/billing/payment.model.js'));
  ({ Subscription } = await import('../../src/modules/platform/billing/subscription.model.js'));
  ({ TenantService } = await import('../../src/modules/platform/tenants/tenant.service.js'));
  ({ BillingService } = await import('../../src/modules/platform/billing/billing.service.js'));
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI);
  await runAsPlatform(async () => {
    for (const m of [Customer, Plan, Payment, Subscription]) await (m as typeof Customer).syncIndexes();
    await Customer.create([row('b1@x.in', { tenantId: B })]);
  });
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

test('query without any context throws (fails closed)', async () => {
  await assert.rejects(() => Customer.find({}).exec(), /without tenant context/);
});

test('create fills tenantId from context', async () => {
  const doc = await inA(() => Customer.create(row('a1@x.in')));
  assert.ok(doc.tenantId.equals(A));
});

test('find only returns the current tenant', async () => {
  const rows = await inA(() => Customer.find({}).lean());
  assert.ok(rows.length > 0 && rows.every((r) => r.tenantId.equals(A)));
});

test('aggregate is scoped to the current tenant', async () => {
  const groups = await inA(() => Customer.aggregate([{ $group: { _id: '$tenantId', n: { $sum: 1 } } }]));
  assert.deepEqual(groups.map((g) => String(g._id)), [String(A)]);
});

test('insertMany refuses rows for another tenant', async () => {
  await assert.rejects(() => inA(() => Customer.insertMany([row('evil1@x.in', { tenantId: B })])), /another tenant/);
  const leaked = await asPlatform(() => Customer.countDocuments({ email: 'evil1@x.in' }));
  assert.equal(leaked, 0);
});

test('insertMany fills tenantId when missing', async () => {
  const [doc] = await inA(() => Customer.insertMany([row('a2@x.in')]));
  assert.ok(doc.tenantId.equals(A));
});

test('bulkWrite cannot update another tenant', async () => {
  await inA(() => Customer.bulkWrite([{ updateMany: { filter: {}, update: { $set: { notes: 'hacked' } } } }]));
  const bRow = await asPlatform(() => Customer.findOne({ tenantId: B }).lean());
  assert.notEqual(bRow?.notes, 'hacked');
});

test('bulkWrite insertOne refuses rows for another tenant', async () => {
  await assert.rejects(() => inA(() => Customer.bulkWrite([{ insertOne: { document: row('evil2@x.in', { tenantId: B }) } }])), /another tenant/);
});

test('replaceOne cannot move a document to another tenant', async () => {
  await assert.rejects(
    () => inA(() => Customer.replaceOne({ email: 'a1@x.in' }, row('a1@x.in', { tenantId: B })).exec()),
    /another tenant/
  );
});

test('save without validation still refuses another tenant', async () => {
  const doc = await inA(() => Customer.findOne({ email: 'a1@x.in' }));
  assert.ok(doc);
  await assert.rejects(
    () => inB(() => doc!.save({ validateBeforeSave: false })),
    /another tenant/
  );
});

test('the same email may exist in two tenants, not twice in one', async () => {
  await inB(() => Customer.create(row('a1@x.in')));
  await assert.rejects(() => inA(() => Customer.create(row('a1@x.in'))), /E11000/);
});

test('a repeated gateway payment id does not activate twice or record two payments', async () => {
  await runAsPlatform(async () => {
    const { tenant } = await TenantService.createTenantWithOwner({
      tenantName: 'Pay Co',
      owner: { name: 'Pay Owner', email: 'pay@co.in', password: 'password123' },
      enforceSingleTrial: false,
    });
    const plan = await Plan.create({ code: 'p1', name: 'P1', priceInPaise: 1000, interval: 'month', limits: { maxUsers: 5, maxCustomers: 50 } });
    const event = { tenantId: tenant._id, planId: plan._id, gateway: 'razorpay' as const, payment: { amountInPaise: 1000, gatewayPaymentId: 'pay_123' } };

    const first = await BillingService.activatePlan(event);
    const second = await BillingService.activatePlan(event);
    assert.equal(String(first._id), String(second._id));

    // Two deliveries at the same moment: one wins, the other is a no-op or a duplicate-key error.
    await Promise.allSettled([BillingService.activatePlan(event), BillingService.activatePlan(event)]);

    assert.equal(await Payment.countDocuments({ gatewayPaymentId: 'pay_123' }), 1);
    assert.equal(await Subscription.countDocuments({ tenantId: tenant._id, status: 'active' }), 1);
  });
});

// Test change (lifecycle phase): the old hourly subscription job was replaced by the lifecycle job.
// The same situations are checked against the new single lifecycle state (and the new retention
// and "ends soon" steps are added). A lapsed paid plan past its grace is now SUSPENDED
// (SUBSCRIPTION_EXPIRED) instead of the old 'expired' status.
test('lifecycle job: ending/ended trials, retention, lapsed plans; rerun is a no-op; nothing deleted', async () => {
  const { runLifecycleJob } = await import('../../src/jobs/lifecycle.job.js');
  const { Tenant } = await import('../../src/modules/platform/tenants/tenant.model.js');
  const day = 24 * 60 * 60 * 1000;
  const ids = await asPlatform(async () => {
    const owner = new Types.ObjectId();
    const plan = await Plan.create({ code: 'job_plan', name: 'Job', priceInPaise: 1, interval: 'month', limits: { maxUsers: 1, maxCustomers: 1 } });
    const lc = (state: string, extra: Record<string, Date> = {}) => ({ lifecycle: { state, ...extra } });
    const [trial, lapsed, overdue, soon, retained] = await Tenant.create([
      { name: 'Trial Ended', slug: 'trial-ended', ownerUserId: owner, ...lc('ACTIVE_TRIAL', { trialStartedAt: new Date(Date.now() - 8 * day), trialEndsAt: new Date(Date.now() - day) }) },
      { name: 'Lapsed', slug: 'lapsed', ownerUserId: owner, ...lc('ACTIVE_PAID') },
      { name: 'Overdue', slug: 'overdue', ownerUserId: owner, ...lc('ACTIVE_PAID') },
      { name: 'Ends Soon', slug: 'ends-soon', ownerUserId: owner, ...lc('ACTIVE_TRIAL', { trialStartedAt: new Date(Date.now() - 6 * day), trialEndsAt: new Date(Date.now() + day) }) },
      { name: 'Retention Over', slug: 'retention-over', ownerUserId: owner, ...lc('TRIAL_EXPIRED', { trialEndsAt: new Date(Date.now() - 20 * day), retentionEndsAt: new Date(Date.now() - day) }) },
    ]);
    const snap = { code: 'job_plan', name: 'Job', priceInPaise: 1, currency: 'INR', interval: 'month', limits: { maxUsers: 1, maxCustomers: 1 }, features: [] };
    await Subscription.create([
      { tenantId: lapsed._id, planId: plan._id, planSnapshot: snap, status: 'active', currentPeriodStart: new Date(Date.now() - 31 * day), currentPeriodEnd: new Date(Date.now() - day) },
      { tenantId: overdue._id, planId: plan._id, planSnapshot: snap, status: 'past_due', currentPeriodStart: new Date(Date.now() - 40 * day), currentPeriodEnd: new Date(Date.now() - 10 * day) },
    ]);
    return { trial: trial._id, lapsed: lapsed._id, overdue: overdue._id, soon: soon._id, retained: retained._id };
  });

  const first = await runLifecycleJob();
  const second = await runLifecycleJob(); // idempotent
  // Test change (audit fix #6): the job result also reports re-requested provisioning (0 here).
  assert.deepEqual({ ...first, withoutLifecycle: 0 }, { provisioningRequested: 0, expiring: 1, expired: 1, cleanupEligible: 1, suspendedForNonPayment: 1, withoutLifecycle: 0 });
  assert.deepEqual({ ...second, withoutLifecycle: 0 }, { provisioningRequested: 0, expiring: 0, expired: 0, cleanupEligible: 0, suspendedForNonPayment: 0, withoutLifecycle: 0 });

  const get = (id: Types.ObjectId) => asPlatform(() => Tenant.findById(id).lean());
  const ended = await get(ids.trial);
  assert.equal(ended?.lifecycle.state, 'TRIAL_EXPIRED');
  // Retention runs from the trial end (14 days by default).
  assert.equal(ended!.lifecycle.retentionEndsAt!.getTime() - ended!.lifecycle.trialEndsAt!.getTime(), 14 * day);
  assert.equal((await get(ids.soon))?.lifecycle.state, 'TRIAL_EXPIRING');
  assert.equal((await get(ids.retained))?.lifecycle.state, 'CLEANUP_ELIGIBLE', 'eligible, never deleted');
  assert.equal((await get(ids.lapsed))?.lifecycle.state, 'ACTIVE_PAID', 'still usable during the grace period');
  assert.equal(await Subscription.countDocuments({ tenantId: ids.lapsed, status: 'past_due' }), 1);
  const overdue = await get(ids.overdue);
  assert.equal(overdue?.lifecycle.state, 'SUSPENDED');
  assert.equal(overdue?.lifecycle.suspendedReason, 'SUBSCRIPTION_EXPIRED');
  // Every change is recorded in the client's history.
  assert.deepEqual(ended!.lifecycle.history!.map((h) => [h.from, h.to]), [['ACTIVE_TRIAL', 'TRIAL_EXPIRED']]);
});
