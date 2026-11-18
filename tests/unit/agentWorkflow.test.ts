/**
 * Agents, policy visibility, follow-ups, family groups and commissions (npm run test:unit).
 *
 * Runs the services the way a request does (tenant context with the member's permissions and, for
 * an agent, their agent id) on a throwaway in-memory MongoDB; never the database in .env.
 * Scenario: Company A has Agent 1 and Agent 2; policy 101 -> Agent 1, 102 -> Agent 2, 103 -> no
 * agent. Company B has its own agent and policy.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';

let rs: MongoMemoryReplSet;
let ctx: typeof import('../../src/core/context/requestContext.js');
let models: typeof import('../../src/core/db/tenantModels.js');
let perms: typeof import('../../src/modules/platform/memberships/permissions.js');
let Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
let User: typeof import('../../src/modules/platform/users/user.model.js').User;
let Policies: typeof import('../../src/modules/tenant/policies/policy.service.js');
let FollowUps: typeof import('../../src/modules/tenant/followups/followUp.service.js');
let Groups: typeof import('../../src/modules/tenant/familyGroups/familyGroup.service.js');
let Commissions: typeof import('../../src/modules/tenant/commissions/commission.service.js');
let Agents: typeof import('../../src/modules/tenant/agents/agent.service.js');
let calc: typeof import('../../src/modules/tenant/commissions/commission.calc.js');

const A = new Types.ObjectId();
const B = new Types.ObjectId();
const admin = new Types.ObjectId();
const agent1 = new Types.ObjectId();
const agent2 = new Types.ObjectId();
const agentB = new Types.ObjectId();
const ids: Record<string, Types.ObjectId> = {};

type Role = 'owner' | 'agent';
/** Runs fn as `user` (role) in company `tenantId`, like tenantContext does. */
const as = <T>(tenantId: Types.ObjectId, user: Types.ObjectId, role: Role, fn: () => Promise<T>) =>
  ctx.runWithContext(
    { tenantId, userId: user, models: models.legacyModels(), permissions: perms.effectivePermissions(role), ...(role === 'agent' ? { agentId: user } : {}) },
    async () => await fn()
  );
const asAdmin = <T>(fn: () => Promise<T>) => as(A, admin, 'owner', fn);
const asAgent1 = <T>(fn: () => Promise<T>) => as(A, agent1, 'agent', fn);
const asAgent2 = <T>(fn: () => Promise<T>) => as(A, agent2, 'agent', fn);
const listQuery = { page: 1, limit: 50 } as const;
const inFuture = (days = 2) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const policy = (n: string, customerId: Types.ObjectId, extra: Record<string, unknown> = {}) => ({
  policyNumber: n, customerId, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 50_000_000, premiumPaise: 4_252_700, netPremiumPaise: 3_604_000,
  premiumFrequency: 'Yearly', startDate: new Date('2026-04-01'), endDate: new Date('2027-03-31'), issueDate: new Date('2026-03-28'), status: 'Active', createdBy: admin, updatedBy: admin, ...extra,
});

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_agent_workflow_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
  });
  ctx = await import('../../src/core/context/requestContext.js');
  models = await import('../../src/core/db/tenantModels.js');
  perms = await import('../../src/modules/platform/memberships/permissions.js');
  ({ Membership } = await import('../../src/modules/platform/memberships/membership.model.js'));
  ({ User } = await import('../../src/modules/platform/users/user.model.js'));
  Policies = await import('../../src/modules/tenant/policies/policy.service.js');
  FollowUps = await import('../../src/modules/tenant/followups/followUp.service.js');
  Groups = await import('../../src/modules/tenant/familyGroups/familyGroup.service.js');
  Commissions = await import('../../src/modules/tenant/commissions/commission.service.js');
  Agents = await import('../../src/modules/tenant/agents/agent.service.js');
  calc = await import('../../src/modules/tenant/commissions/commission.calc.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  await ctx.runAsPlatform(async () => {
    const m = models.legacyModels();
    for (const model of Object.values(m)) await model.syncIndexes();
    await Membership.syncIndexes();
  });
  await mongoose.connection.collection('tenants').insertMany([{ _id: A, name: 'Company A', slug: 'company-a', usage: { users: 3 } }, { _id: B, name: 'Company B', slug: 'company-b', usage: { users: 1 } }] as never[]);
  for (const [id, name] of [[admin, 'Owner A'], [agent1, 'Agent One'], [agent2, 'Agent Two'], [agentB, 'Agent B']] as const) {
    await User.create({ _id: id, name, email: `${name.replace(/\s/g, '').toLowerCase()}@x.in`, password: 'password123' });
  }
  await Membership.create([
    { userId: admin, tenantId: A, role: 'owner', status: 'active' },
    { userId: agent1, tenantId: A, role: 'agent', status: 'active' },
    { userId: agent2, tenantId: A, role: 'agent', status: 'active' },
    { userId: agentB, tenantId: B, role: 'agent', status: 'active' },
  ]);
  await asAdmin(async () => {
    const { Customer, Policy } = models.tenantModels();
    const c = await Customer.create({ name: 'Ravi Kumar', phone: '9876500001', createdBy: admin });
    ids.customer = c._id;
    ids.p101 = (await Policy.create(policy('P101', c._id)))._id;
    ids.p102 = (await Policy.create(policy('P102', c._id)))._id;
    ids.p103 = (await Policy.create(policy('P103', c._id, { type: 'Motor', odPremiumPaise: 1_000_000, details: { motor_cover_type: 'Package' } })))._id;
  });
  await as(B, agentB, 'owner', async () => {
    const { Customer, Policy } = models.tenantModels();
    const c = await Customer.create({ name: 'Other Co Customer', phone: '9876500002', createdBy: agentB });
    ids.pB = (await Policy.create({ ...policy('PB1', c._id), createdBy: agentB, updatedBy: agentB, agentId: agentB }))._id;
  });
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

// ---------- permissions ----------

test('agent permissions are capped: a grant outside what agents may hold is ignored', () => {
  // Phase 3: agents manage their own customers and families (scoped on the server), nothing more.
  const p = perms.effectivePermissions('agent', ['customers.delete', 'policies.create', 'claims.read', 'billing.read', 'team.manage', 'policies.update']);
  assert.ok(p.includes('policies.read') && p.includes('policies.update'));
  assert.ok(p.includes('customers.read') && p.includes('familyGroups.manage'), 'own customers and families');
  // Policy credits phase: agents upload policy PDFs (policies.create), paid from their allocation.
  assert.ok(p.includes('policies.create'), 'agents upload policies');
  assert.ok(!p.includes('customers.delete') && !p.includes('claims.read') && !p.includes('billing.read'));
  assert.ok(!p.includes('team.manage') && !p.includes('policies.assign') && !p.includes('commissions.manage') && !p.includes('agents.manage') && !p.includes('settings.manage'));
});

// ---------- assignment ----------

test('admin assigns policies to agents; the history records who, when, from and to', async () => {
  await asAdmin(() => Policies.assignAgent(ids.p101.toString(), agent1.toString(), admin));
  const p102 = await asAdmin(() => Policies.assignAgent(ids.p102.toString(), agent2.toString(), admin));
  assert.equal(p102.agent?.name, 'Agent Two');
  assert.equal(p102.agentHistory.length, 1);
  assert.equal(p102.agentHistory[0].toName, 'Agent Two');
  assert.equal((p102.agentHistory[0].by as { name?: string } | null)?.name, 'Owner A');
});

test('assignment refuses an agent of another company, a non-agent and an inactive agent', async () => {
  await assert.rejects(() => asAdmin(() => Policies.assignAgent(ids.p103.toString(), agentB.toString(), admin)), (e: { code?: string }) => e.code === 'AGENT_NOT_FOUND');
  await assert.rejects(() => asAdmin(() => Policies.assignAgent(ids.p103.toString(), admin.toString(), admin)), (e: { code?: string }) => e.code === 'AGENT_NOT_FOUND');
  await Membership.updateOne({ userId: agent2, tenantId: A }, { $set: { status: 'suspended' } });
  await assert.rejects(() => asAdmin(() => Policies.assignAgent(ids.p103.toString(), agent2.toString(), admin)), (e: { code?: string }) => e.code === 'AGENT_INACTIVE');
  await Membership.updateOne({ userId: agent2, tenantId: A }, { $set: { status: 'active' } });
});

test('an agent cannot assign policies, not even to themselves', async () => {
  await assert.rejects(() => asAgent1(() => Policies.assignAgent(ids.p101.toString(), agent1.toString(), agent1)), (e: { code?: string }) => e.code === 'AGENT_CANNOT_ASSIGN');
});

test('a policy of another company cannot be assigned (not found)', async () => {
  await assert.rejects(() => asAdmin(() => Policies.assignAgent(ids.pB.toString(), agent1.toString(), admin)), /Policy not found/);
});

// ---------- visibility ----------

test('Agent 1 sees only policy 101; Agent 2 only 102; the admin sees all three', async () => {
  const mine1 = await asAgent1(() => Policies.list(listQuery));
  assert.deepEqual(mine1.policies.map((p) => p.policyNumber), ['P101']);
  const mine2 = await asAgent2(() => Policies.list(listQuery));
  assert.deepEqual(mine2.policies.map((p) => p.policyNumber), ['P102']);
  const all = await asAdmin(() => Policies.list(listQuery));
  assert.equal(all.total, 3);
});

test("direct access to another agent's or another company's policy is refused (404)", async () => {
  await assert.rejects(() => asAgent1(() => Policies.getById(ids.p102.toString())), /Policy not found/);
  await assert.rejects(() => asAgent1(() => Policies.getById(ids.p103.toString())), /Policy not found/);
  await assert.rejects(() => asAgent1(() => Policies.getById(ids.pB.toString())), /Policy not found/);
  await assert.rejects(() => asAgent1(() => Policies.update(ids.p102.toString(), { notes: 'x' }, agent1)), /Policy not found/);
  await assert.rejects(() => asAgent1(() => Policies.changeStatus(ids.p102.toString(), 'Cancelled', agent1)), /Policy not found/);
  const own = await asAgent1(() => Policies.getById(ids.p101.toString()));
  assert.equal(own.policyNumber, 'P101');
});

test('search, filters, export and dashboard counts stay within the agent scope', async () => {
  const searched = await asAgent1(() => Policies.list({ ...listQuery, search: 'P10' }));
  assert.deepEqual(searched.policies.map((p) => p.policyNumber), ['P101']);
  const filtered = await asAgent1(() => Policies.list({ ...listQuery, agentId: agent2.toString() }));
  assert.equal(filtered.total, 0, "filtering by another agent's id returns nothing");
  const exported = await asAgent1(() => Policies.exportRows({}));
  assert.equal(exported.rows.length, 2, 'header + one row');
  const summary = await asAgent1(() => Policies.summary());
  assert.equal(summary.totals.policies, 1);
});

test('admin filters: agent, unassigned, product, sub-product, financial year and date range', async () => {
  assert.equal((await asAdmin(() => Policies.list({ ...listQuery, agentId: agent1.toString() }))).total, 1);
  assert.deepEqual((await asAdmin(() => Policies.list({ ...listQuery, agentId: 'none' }))).policies.map((p) => p.policyNumber), ['P103']);
  assert.equal((await asAdmin(() => Policies.list({ ...listQuery, type: 'Motor' }))).total, 1);
  assert.equal((await asAdmin(() => Policies.list({ ...listQuery, subProduct: 'Package' }))).total, 1);
  assert.equal((await asAdmin(() => Policies.list({ ...listQuery, fy: '2025-26' }))).total, 3, 'issued 28 March 2026');
  assert.equal((await asAdmin(() => Policies.list({ ...listQuery, fy: '2026-27' }))).total, 0);
  assert.equal((await asAdmin(() => Policies.list({ ...listQuery, startFrom: '2026-04-01', startTo: '2026-04-01' }))).total, 3);
  assert.equal((await asAdmin(() => Policies.list({ ...listQuery, endFrom: '2027-04-01' }))).total, 0);
  await assert.rejects(() => asAdmin(() => Policies.list({ ...listQuery, fy: '2025-27' })), (e: { code?: string }) => e.code === 'INVALID_FY');
});

// ---------- follow-ups ----------

test('follow-ups: several per policy, none overwritten; reschedule keeps the old one as Rescheduled', async () => {
  const f1 = await asAgent1(() => FollowUps.create({ policyId: ids.p101.toString(), date: inFuture(1), time: '10:30', notes: 'Renewal call' }, agent1));
  assert.equal((f1.createdBy as { name?: string } | null)?.name, 'Agent One', 'the agent is the creator');
  await asAdmin(() => FollowUps.create({ policyId: ids.p101.toString(), date: inFuture(5), time: '16:00' }, admin));
  const moved = await asAgent1(() => FollowUps.reschedule(f1._id.toString(), { date: inFuture(3), time: '11:00' }, agent1));
  assert.equal(moved.status, 'Pending');
  assert.equal(moved.notes, 'Renewal call', 'notes carried over');
  const history = await asAdmin(() => FollowUps.list({ page: 1, limit: 50, view: 'all', policyId: ids.p101.toString() }));
  assert.deepEqual(history.followUps.map((f) => f.status).sort(), ['Pending', 'Pending', 'Rescheduled']);
  await assert.rejects(() => asAgent1(() => FollowUps.complete(f1._id.toString(), {}, agent1)), (e: { code?: string }) => e.code === 'FOLLOW_UP_CLOSED');
  const done = await asAgent1(() => FollowUps.complete(moved._id.toString(), { outcome: 'Customer will renew' }, agent1));
  assert.equal(done.status, 'Completed');
});

test('follow-ups: past dates refused; agents see and change only follow-ups of their own policies', async () => {
  await assert.rejects(() => asAdmin(() => FollowUps.create({ policyId: ids.p102.toString(), date: '2020-01-01', time: '10:00' }, admin)), (e: { code?: string }) => e.code === 'FOLLOW_UP_IN_PAST');
  const f2 = await asAdmin(() => FollowUps.create({ policyId: ids.p102.toString(), date: inFuture(2), time: '09:00' }, admin));
  await assert.rejects(() => asAgent1(() => FollowUps.create({ policyId: ids.p102.toString(), date: inFuture(2), time: '09:00' }, agent1)), /Policy not found/);
  await assert.rejects(() => asAgent1(() => FollowUps.cancel(f2._id.toString(), {}, agent1)), /Follow-up not found/);
  const agent1List = await asAgent1(() => FollowUps.list({ page: 1, limit: 50, view: 'all' }));
  assert.ok(agent1List.followUps.every((f) => f.policyId.equals(ids.p101)));
  const agent2List = await asAgent2(() => FollowUps.list({ page: 1, limit: 50, view: 'pending' }));
  assert.deepEqual(agent2List.followUps.map((f) => f._id.toString()), [f2._id.toString()]);
});

test('follow-ups: overdue = pending and past its time', async () => {
  const { FollowUp } = models.legacyModels();
  const past = await ctx.runWithContext({ tenantId: A }, async () => FollowUp.create({ policyId: ids.p103, dueAt: new Date(Date.now() - 3_600_000), status: 'Pending', createdBy: admin, updatedBy: admin }));
  const overdue = await asAdmin(() => FollowUps.list({ page: 1, limit: 50, view: 'overdue' }));
  assert.ok(overdue.followUps.some((f) => f._id.equals(past._id) && f.effectiveStatus === 'Overdue'));
  assert.ok(overdue.counts.overdue >= 1);
});

// ---------- family groups ----------

test('family groups: create, unique name, duplicate and second "Self" members refused', async () => {
  const g = await asAdmin(() => Groups.create({ name: 'Kumar Family', primaryContactName: 'Ravi Kumar', members: [{ name: 'Ravi Kumar', relationship: 'Self', customerId: ids.customer.toString() }] }, admin));
  ids.group = g._id as Types.ObjectId;
  await assert.rejects(() => asAdmin(() => Groups.create({ name: 'kumar  family' }, admin)), (e: { code?: string }) => e.code === 'DUPLICATE');
  await assert.rejects(() => asAdmin(() => Groups.addMember(ids.group.toString(), { name: 'Someone', relationship: 'Self' }, admin)), (e: { code?: string }) => e.code === 'DUPLICATE_MEMBER');
  await assert.rejects(() => asAdmin(() => Groups.addMember(ids.group.toString(), { name: 'Ravi', relationship: 'Other', customerId: ids.customer.toString() }, admin)), (e: { code?: string }) => e.code === 'DUPLICATE_MEMBER');
  const withWife = await asAdmin(() => Groups.addMember(ids.group.toString(), { name: 'Sita Kumar', relationship: 'Spouse', gender: 'Female', dateOfBirth: '1990-05-01' }, admin));
  assert.equal(withWife.members.length, 2);
  await assert.rejects(() => asAdmin(() => Groups.addMember(ids.group.toString(), { name: 'sita kumar', relationship: 'Spouse', dateOfBirth: '1990-05-01' }, admin)), (e: { code?: string }) => e.code === 'DUPLICATE_MEMBER');
});

test('family groups: assign a policy, move it, and protect other companies', async () => {
  const g = await asAdmin(() => Groups.assignPolicy(ids.group.toString(), ids.p101.toString(), admin));
  assert.deepEqual(g.policies.map((p) => p.policyNumber), ['P101']);
  const p = await asAdmin(() => Policies.getById(ids.p101.toString()));
  assert.equal(p.familyGroup?.name, 'Kumar Family');
  assert.equal((p.insuredPersons ?? []).length, 0, 'insured persons untouched');
  await assert.rejects(() => asAdmin(() => Groups.assignPolicy(ids.group.toString(), ids.pB.toString(), admin)), /Policy not found/);
  await assert.rejects(() => as(B, agentB, 'owner', () => Groups.get(ids.group.toString())), /Family group not found/);
  const other = await asAdmin(() => Groups.create({ name: 'Second Family' }, admin));
  await asAdmin(() => Groups.assignPolicy(other._id.toString(), ids.p101.toString(), admin));
  assert.equal((await asAdmin(() => Groups.get(ids.group.toString()))).policies.length, 0, 'moved to the other group');
  const removed = await asAdmin(() => Groups.remove(other._id.toString(), admin));
  assert.equal(removed.policiesUnlinked, 1);
  assert.equal((await asAdmin(() => Policies.getById(ids.p101.toString()))).familyGroup, null, 'policy kept, unlinked');
});

// ---------- commissions ----------

test('commission arithmetic: the brief example, rounding and large amounts', () => {
  assert.deepEqual(calc.calculate({ premiumPaise: 3_604_000, calculation: 'Percentage', rateBp: 1000, tdsBp: 500 }), { commissionPaise: 360_400, tdsPaise: 18_020, payoutPaise: 342_380 });
  assert.deepEqual(calc.calculate({ premiumPaise: 3_604_000, calculation: 'Percentage', rateBp: 0, tdsBp: 0 }), { commissionPaise: 0, tdsPaise: 0, payoutPaise: 0 });
  assert.deepEqual(calc.calculate({ premiumPaise: 0, calculation: 'Fixed', fixedPaise: 250_000, tdsBp: 1000 }), { commissionPaise: 250_000, tdsPaise: 25_000, payoutPaise: 225_000 });
  assert.equal(calc.applyBp(333, 1250), 42, '41.625 paise rounds half up to 42');
  assert.equal(calc.applyBp(1e13, 9999), 9_999_000_000_000, 'no precision loss above 2^53');
  assert.equal(calc.percentToBp(12.5), 1250);
  assert.equal(calc.percentToBp(0.07), 7);
  assert.equal(calc.percentToBp(1.005), null, 'more than 2 decimals');
});

test('commission: net and gross basis, one open record per policy, edit only while Pending', async () => {
  const net = await asAdmin(() => Commissions.create({ policyId: ids.p101.toString(), premiumBasis: 'Net', calculation: 'Percentage', ratePercent: 10, tdsPercent: 5 }, admin));
  assert.equal(net.premiumPaise, 3_604_000);
  assert.equal(net.payoutPaise, 342_380);
  assert.equal(net.rateBp, 1000);
  assert.equal(net.agent?.name, 'Agent One', 'agent copied from the policy');
  await assert.rejects(() => asAdmin(() => Commissions.create({ policyId: ids.p101.toString(), premiumBasis: 'Gross', calculation: 'Percentage', ratePercent: 1, tdsPercent: 0 }, admin)), (e: { code?: string }) => e.code === 'COMMISSION_EXISTS');
  const gross = await asAdmin(() => Commissions.update(net._id.toString(), { premiumBasis: 'Gross' }, admin));
  assert.equal(gross.premiumPaise, 4_252_700, 'gross premium of the policy');
  assert.equal(gross.commissionPaise, 425_270);
  await asAdmin(() => Commissions.changeStatus(net._id.toString(), { status: 'Approved' }, admin));
  await assert.rejects(() => asAdmin(() => Commissions.update(net._id.toString(), { ratePercent: 20 }, admin)), (e: { code?: string }) => e.code === 'COMMISSION_LOCKED');
  await assert.rejects(() => asAdmin(() => Commissions.changeStatus(net._id.toString(), { status: 'Paid', paidOn: inFuture(3) }, admin)), /future/);
  const paid = await asAdmin(() => Commissions.changeStatus(net._id.toString(), { status: 'Paid', paymentReference: 'NEFT-123' }, admin));
  assert.equal(paid.status, 'Paid');
  await assert.rejects(() => asAdmin(() => Commissions.changeStatus(net._id.toString(), { status: 'Cancelled' }, admin)), (e: { code?: string }) => e.code === 'INVALID_TRANSITION');
});

test('commission: fixed amount, OD basis only for Motor, cancelled frees the policy for a new record', async () => {
  await assert.rejects(() => asAdmin(() => Commissions.create({ policyId: ids.p102.toString(), premiumBasis: 'OD', calculation: 'Percentage', ratePercent: 10, tdsPercent: 0 }, admin)), (e: { code?: string }) => e.code === 'INVALID_BASIS');
  const od = await asAdmin(() => Commissions.create({ policyId: ids.p103.toString(), premiumBasis: 'OD', calculation: 'Percentage', ratePercent: 15, tdsPercent: 2 }, admin));
  assert.equal(od.commissionPaise, 150_000);
  assert.equal(od.payoutPaise, 147_000);
  const fixed = await asAdmin(() => Commissions.create({ policyId: ids.p102.toString(), premiumBasis: 'Net', calculation: 'Fixed', fixedPaise: 200_000, tdsPercent: 10 }, admin));
  assert.equal(fixed.payoutPaise, 180_000);
  await asAdmin(() => Commissions.changeStatus(fixed._id.toString(), { status: 'Cancelled', reason: 'Wrong rate' }, admin));
  const again = await asAdmin(() => Commissions.create({ policyId: ids.p102.toString(), premiumBasis: 'Net', calculation: 'Fixed', fixedPaise: 100_000, tdsPercent: 0 }, admin));
  assert.equal(again.status, 'Pending');
});

test("commission: agents see only their own records and can't change any", async () => {
  const mine = await asAgent1(() => Commissions.list({ page: 1, limit: 50 }));
  assert.ok(mine.commissions.length >= 1 && mine.commissions.every((c) => c.agentId?.equals(agent1)));
  const filtered = await asAgent1(() => Commissions.list({ page: 1, limit: 50, agentId: agent2.toString() }));
  assert.ok(filtered.commissions.every((c) => c.agentId?.equals(agent1)), "another agent's id filter is ignored for agents");
  const theirs = (await asAdmin(() => Commissions.list({ page: 1, limit: 50, agentId: agent2.toString() }))).commissions[0];
  await assert.rejects(() => asAgent1(() => Commissions.get(theirs._id.toString())), /Commission not found/);
  await assert.rejects(() => asAgent1(() => Commissions.create({ policyId: ids.p101.toString(), premiumBasis: 'Net', calculation: 'Fixed', fixedPaise: 1, tdsPercent: 0 }, agent1)), (e: { code?: string }) => e.code === 'PERMISSION_REQUIRED');
  const byAgent = await asAgent1(() => Commissions.byAgent({}));
  assert.equal(byAgent.length, 1);
});

test('policy with commission records cannot be deleted (cancel instead)', async () => {
  const { Policy } = models.legacyModels();
  await ctx.runWithContext({ tenantId: A }, async () => Policy.updateOne({ _id: ids.p103 }, { $set: { status: 'Draft' } }));
  await assert.rejects(() => asAdmin(() => Policies.remove(ids.p103.toString())), (e: { code?: string }) => e.code === 'POLICY_HAS_COMMISSIONS');
});

// ---------- agents module ----------

test('agents: list with business figures, unique agent code, deactivate / activate frees and takes a seat', async () => {
  const list = await asAdmin(() => Agents.list({ status: 'all' }));
  assert.deepEqual(list.map((a) => a.name).sort(), ['Agent One', 'Agent Two'], 'only this company, only agents');
  assert.equal(list.find((a) => a.name === 'Agent One')?.stats.policies, 1);
  await asAdmin(() => Agents.updateProfile(agent1.toString(), { agentCode: 'ag-001', workPhone: '9876543210', address: 'Surat' }, admin));
  await assert.rejects(() => asAdmin(() => Agents.updateProfile(agent2.toString(), { agentCode: 'AG-001' }, admin)), (e: { code?: string }) => e.code === 'DUPLICATE');
  const off = await asAdmin(() => Agents.setStatus(agent2.toString(), 'inactive', admin));
  assert.equal(off.status, 'inactive');
  const tenant = await mongoose.connection.collection('tenants').findOne({ _id: A });
  assert.equal((tenant as { usage: { users: number } }).usage.users, 2, 'seat given back');
  assert.deepEqual((await asAdmin(() => Agents.options())).map((a) => a.name), ['Agent One'], 'inactive agents are not offered');
  await asAdmin(() => Agents.setStatus(agent2.toString(), 'active', admin));
  await assert.rejects(() => as(B, agentB, 'owner', () => Agents.get(agent1.toString())), /Agent not found/);
});
