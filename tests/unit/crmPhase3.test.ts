/**
 * Phase 3 business rules (npm run test:unit): insurer / insurance-type masters and matching, the
 * company master (catalogue links, duplicates, merges), customer ownership and agent scoping,
 * duplicate customers and merging, families across agents, the customer portal, the agent policy
 * edit locks and the Customer Book figures.
 *
 * Runs the services the way a request does (tenant context with the member's permissions and, for
 * an agent, their agent ids) on a throwaway in-memory MongoDB; never the database in .env.
 * Scenario: Company A with a main agent (MAIN) and two sub-agents (SUB1, SUB2); Company B apart.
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
let Masters: typeof import('../../src/modules/platform/masters/masters.service.js');
let Match: typeof import('../../src/modules/platform/masters/masters.match.js');
let Insurers: typeof import('../../src/modules/tenant/insurers/insurer.service.js');
let Lookup: typeof import('../../src/modules/tenant/insurers/insurer.lookup.js');
let PolicyTypes: typeof import('../../src/modules/tenant/policies/policyTypes.js');
let Policies: typeof import('../../src/modules/tenant/policies/policy.service.js');
let Customers: typeof import('../../src/modules/tenant/customers/customer.service.js');
let Book: typeof import('../../src/modules/tenant/customers/customerBook.service.js');
let Groups: typeof import('../../src/modules/tenant/familyGroups/familyGroup.service.js');
let Portal: typeof import('../../src/modules/tenant/portal/portal.service.js');
let AuditLog: typeof import('../../src/modules/platform/audit/auditLog.model.js').AuditLog;

const A = new Types.ObjectId();
const B = new Types.ObjectId();
const admin = new Types.ObjectId();
const adminB = new Types.ObjectId();
const MAIN = new Types.ObjectId();
const SUB1 = new Types.ObjectId();
const SUB2 = new Types.ObjectId();
const ids: Record<string, Types.ObjectId> = {};

const asOwner = <T>(tenantId: Types.ObjectId, user: Types.ObjectId, fn: () => Promise<T>) =>
  ctx.runWithContext({ tenantId, userId: user, models: models.legacyModels(), permissions: perms.effectivePermissions('owner') }, async () => await fn());
const asAdmin = <T>(fn: () => Promise<T>) => asOwner(A, admin, fn);
/** An agent of Company A; MAIN sees its sub-agents (policies.team), as tenantContext computes. */
const asAgent = <T>(agentId: Types.ObjectId, fn: () => Promise<T>) =>
  ctx.runWithContext(
    { tenantId: A, userId: agentId, models: models.legacyModels(), permissions: perms.effectivePermissions('agent', ['policies.update']), agentId, agentIds: agentId.equals(MAIN) ? [MAIN, SUB1, SUB2] : [agentId] },
    async () => await fn()
  );
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000);
const policy = (n: string, customerId: Types.ObjectId, extra: Record<string, unknown> = {}) => ({
  policyNumber: n, customerId, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 50_000_000, premiumPaise: 3_000_000, netPremiumPaise: 2_542_400,
  premiumFrequency: 'Yearly', startDate: day(-30), endDate: day(335), status: 'Active', createdBy: admin, updatedBy: admin, ...extra,
});

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_crm_phase3_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    EMAIL_TRANSPORT: 'disabled',
  });
  ctx = await import('../../src/core/context/requestContext.js');
  models = await import('../../src/core/db/tenantModels.js');
  perms = await import('../../src/modules/platform/memberships/permissions.js');
  Masters = await import('../../src/modules/platform/masters/masters.service.js');
  Match = await import('../../src/modules/platform/masters/masters.match.js');
  Insurers = await import('../../src/modules/tenant/insurers/insurer.service.js');
  Lookup = await import('../../src/modules/tenant/insurers/insurer.lookup.js');
  PolicyTypes = await import('../../src/modules/tenant/policies/policyTypes.js');
  Policies = await import('../../src/modules/tenant/policies/policy.service.js');
  Customers = await import('../../src/modules/tenant/customers/customer.service.js');
  Book = await import('../../src/modules/tenant/customers/customerBook.service.js');
  Groups = await import('../../src/modules/tenant/familyGroups/familyGroup.service.js');
  Portal = await import('../../src/modules/tenant/portal/portal.service.js');
  ({ AuditLog } = await import('../../src/modules/platform/audit/auditLog.model.js'));
  await import('../../src/modules/platform/models.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  await ctx.runAsPlatform(async () => {
    for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  });
  await mongoose.connection.collection('tenants').insertMany([
    { _id: A, name: 'Company A', slug: 'company-a', usage: { users: 4, customers: 0 }, lifecycle: { state: 'ACTIVE_PAID' }, infra: { status: 'LEGACY_SHARED' } },
    { _id: B, name: 'Company B', slug: 'company-b', usage: { users: 1, customers: 0 }, lifecycle: { state: 'ACTIVE_PAID' }, infra: { status: 'LEGACY_SHARED' } },
  ] as never[]);
  await asAdmin(async () => {
    const { StaffProfile } = models.tenantModels();
    await StaffProfile.create([
      { userId: MAIN, isAgent: true, firstName: 'Main', lastName: 'Agent', agentStatus: 'active', updatedBy: admin },
      { userId: SUB1, isAgent: true, firstName: 'Sub', lastName: 'One', parentAgentId: MAIN, agentStatus: 'active', updatedBy: admin },
      { userId: SUB2, isAgent: true, firstName: 'Sub', lastName: 'Two', parentAgentId: MAIN, agentStatus: 'active', updatedBy: admin },
    ]);
  });
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

// ---------- insurer master and matching ----------

test('HDFC Life and HDFC ERGO: separate legal insurers in one group; printed variants resolve to the right one', async () => {
  for (const printed of ['HDFC Life', 'HDFC Life Insurance', 'HDFC Life Insurance Company Limited', 'HDFC LIFE INSURANCE CO. LTD.', 'HDFC Standard Life Insurance']) {
    const m = await Match.matchInsurer(printed);
    assert.equal(m.insurer?.code, 'HDFC_LIFE', printed);
    assert.equal(m.insurer?.group?.name, 'HDFC');
  }
  for (const printed of ['HDFC ERGO', 'HDFC ERGO General Insurance Company Limited', 'HDFC Ergo General Insurance Co Ltd']) {
    const m = await Match.matchInsurer(printed);
    assert.equal(m.insurer?.code, 'HDFC_ERGO', printed);
    assert.equal(m.insurer?.category, 'General');
  }
  const life = await Match.matchInsurer('HDFC Life');
  const ergo = await Match.matchInsurer('HDFC ERGO');
  assert.notEqual(life.insurer!.id, ergo.insurer!.id, 'never the same legal insurer');
  assert.equal(life.insurer!.group!.id, ergo.insurer!.group!.id, 'same group');
});

test('a group name alone, a partial name or an unknown name is never chosen automatically', async () => {
  const group = await Match.matchInsurer('HDFC');
  assert.equal(group.insurer, null);
  assert.deepEqual(group.candidates.map((c) => c.code).sort(), ['HDFC_ERGO', 'HDFC_LIFE']);
  assert.ok(group.candidates.every((c) => c.confidence === 'Low'));
  const partial = await Match.matchInsurer('HDFC ERGO General Insurance - Retail Health Division');
  assert.equal(partial.insurer, null);
  assert.equal(partial.candidates[0]?.code, 'HDFC_ERGO');
  assert.equal(partial.candidates[0]?.confidence, 'Medium');
  const unknown = await Match.matchInsurer('Imaginary Assurance Society');
  assert.equal(unknown.insurer, null);
  assert.deepEqual(unknown.candidates, []);
});

test('master: a name or alias belongs to one legal insurer only; records are audited', async () => {
  const groups = await Masters.listGroups();
  const hdfc = groups.find((g) => g.code === 'HDFC')!;
  await assert.rejects(
    () => Masters.createInsurer({ code: 'HDFC_DUP', displayName: 'HDFC Life Duplicate', legalName: 'Another Company Limited', category: 'Life', groupId: hdfc._id.toString(), aliases: ['HDFC Life Insurance Company Limited'] }, admin),
    (e: { code?: string }) => e.code === 'NAME_IN_USE'
  );
  const created = await Masters.createInsurer({ code: 'HDFC_SALES', displayName: 'HDFC Sales', legalName: 'HDFC Sales Private Limited', category: 'General', groupId: hdfc._id.toString(), aliases: [] }, admin);
  assert.equal(created?.group?.name, 'HDFC');
  await Masters.updateInsurer(created!.id, { active: false }, admin);
  assert.equal((await Match.matchInsurer('HDFC Sales')).insurer, null, 'inactive insurers are not matched');
  assert.ok(await AuditLog.exists({ action: 'platform.master.insurer.created', resourceId: created!.id }));
});

// ---------- company master (each company's list) ----------

test('company list: naming variations never duplicate; HDFC Life and HDFC ERGO stay two entries', async () => {
  await asAdmin(async () => {
    const life = await Lookup.ensureCompany('HDFC Life Insurance Company Limited', admin);
    assert.equal(life.added, true);
    const again = await Lookup.ensureCompany('HDFC Standard Life Insurance', admin);
    assert.equal(again.added, false);
    assert.ok(again._id.equals(life._id), 'an alias of the same legal insurer finds the same entry');
    const ergo = await Lookup.ensureCompany('HDFC ERGO General Insurance Company Limited', admin);
    assert.ok(!ergo._id.equals(life._id), 'a different legal insurer is a different entry');
    ids.life = life._id;
    ids.ergo = ergo._id;
    const list = await Insurers.list();
    assert.equal(list.find((c) => c.id === life._id.toString())?.catalog?.code, 'HDFC_LIFE');
    assert.equal(list.find((c) => c.id === ergo._id.toString())?.catalog?.group?.name, 'HDFC');
  });
});

test('company list: duplicates of one insurer merge (policies move); two legal insurers never merge', async () => {
  await asAdmin(async () => {
    const { InsuranceCompany, Customer, Policy } = models.tenantModels();
    const dup = await InsuranceCompany.create({ name: 'HDFC Life Ins (old entry)', key: 'hdfc life ins old entry', createdBy: admin });
    const cust = await Customer.create({ name: 'Merge Test', phone: '9000000099', createdBy: admin });
    const p = await Policy.create(policy('INS-M-1', cust._id, { insuranceCompanyId: dup._id, insurer: dup.name }));
    await assert.rejects(() => Insurers.merge(ids.life.toString(), ids.ergo.toString(), admin), (e: { code?: string }) => e.code === 'DIFFERENT_INSURERS');
    const merged = await Insurers.merge(dup._id.toString(), ids.life.toString(), admin);
    assert.equal(merged.policiesMoved, 1);
    const moved = await Policy.findById(p._id).lean();
    assert.ok(moved!.insuranceCompanyId!.equals(ids.life));
    assert.ok(merged.aliases.includes('HDFC Life Ins (old entry)'));
    assert.ok(await AuditLog.exists({ action: 'tenant.insurer.merged' }));
  });
});

test('company list: one company never sees another company’s entries', async () => {
  const other = await asOwner(B, adminB, () => Insurers.list());
  assert.equal(other.length, 0);
  await assert.rejects(() => asOwner(B, adminB, () => Insurers.update(ids.life.toString(), { name: 'Stolen' }, adminB)), /not found/i);
});

// ---------- insurance type master ----------

test('insurance types: master codes, Personal Accident on the Other form, mismatches refused, older policies filled in', async () => {
  assert.equal(await PolicyTypes.resolveTypeCode('Health', { health_cover_type: 'Floater' }), 'Health');
  assert.equal(await PolicyTypes.resolveTypeCode('Other', { policy_category: 'Personal Accident' }), 'PersonalAccident');
  assert.equal(await PolicyTypes.resolveTypeCode('Other', { policy_category: 'Personal Accident' }, 'PersonalAccident'), 'PersonalAccident');
  await assert.rejects(() => PolicyTypes.resolveTypeCode('Health', null, 'PersonalAccident'), (e: { code?: string }) => e.code === 'INSURANCE_TYPE_MISMATCH');
  await assert.rejects(() => PolicyTypes.resolveTypeCode('Health', null, 'NoSuchType'), (e: { code?: string }) => e.code === 'INSURANCE_TYPE_UNKNOWN');
  const m = await Match.matchInsuranceType({ formType: 'Health', details: { health_cover_type: 'Family Floater' } });
  assert.equal(m.subTypeCode, 'Floater', 'sub-type by its name');
  await asAdmin(async () => {
    const { Customer, Policy } = models.tenantModels();
    const c = await Customer.create({ name: 'Old Policy Holder', phone: '9000000098', createdBy: admin });
    const old = await Policy.create(policy('OLD-PA-1', c._id, { type: 'Other', details: { policy_category: 'Personal Accident' } }));
    await Policy.updateOne({ _id: old._id }, { $unset: { insuranceTypeCode: 1 } });
    await PolicyTypes.ensurePolicyTypeCodes();
    assert.equal((await Policy.findById(old._id).lean())!.insuranceTypeCode, 'PersonalAccident');
  });
});

// ---------- customers: ownership and agent scope ----------

test('agents: own customers + customers of their policies; a main agent sees sub-agent portfolios, a sub-agent only theirs', async () => {
  // SUB1 creates a customer (owned); the company assigns a policy of a company customer to SUB2.
  ids.sub1Cust = (await asAgent(SUB1, () => Customers.create({ name: 'Harshit Kapadia', phone: '9876549901', status: 'Active' }, SUB1)))._id;
  await asAdmin(async () => {
    const { Customer, Policy } = models.tenantModels();
    ids.compCust = (await Customer.create({ name: 'Rajesh Kapadia', phone: '9876549901', createdBy: admin }))._id;
    ids.p2 = (await Policy.create(policy('AG-P2', ids.compCust, { agentId: SUB2 })))._id;
    ids.p1 = (await Policy.create(policy('AG-P1', ids.sub1Cust, { agentId: SUB1, insurer: 'HDFC ERGO', insuranceCompanyId: ids.ergo })))._id;
    ids.hidden = (await Customer.create({ name: 'Unrelated Customer', phone: '9111111111', createdBy: admin }))._id;
  });
  const sub1 = (await asAgent(SUB1, () => Customers.list({ page: 1, limit: 50 }))).customers.map((c) => c.name);
  assert.deepEqual(sub1, ['Harshit Kapadia']);
  const sub2 = (await asAgent(SUB2, () => Customers.list({ page: 1, limit: 50 }))).customers.map((c) => c.name);
  assert.deepEqual(sub2, ['Rajesh Kapadia'], 'customer of a policy assigned to them');
  const main = (await asAgent(MAIN, () => Customers.list({ page: 1, limit: 50 }))).customers.map((c) => c.name).sort();
  assert.deepEqual(main, ['Harshit Kapadia', 'Rajesh Kapadia'], 'their sub-agents’ portfolios, not every company customer');
  await assert.rejects(() => asAgent(SUB1, () => Customers.getById(ids.compCust.toString())), /Customer not found/);
  await assert.rejects(() => asAgent(SUB1, () => Customers.getById(ids.hidden.toString())), /Customer not found/, 'guessed id');
  await assert.rejects(() => asAgent(SUB2, () => Book.profile(ids.sub1Cust.toString())), /Customer not found/);
  await assert.rejects(() => asOwner(B, adminB, () => Customers.getById(ids.sub1Cust.toString())), /Customer not found/, 'other company');
  const owned = await asAdmin(() => Customers.getById(ids.sub1Cust.toString()));
  assert.ok((owned as { ownerAgentId?: Types.ObjectId }).ownerAgentId?.equals(SUB1));
});

test('agents: contact details of a company customer can be updated, the name cannot; their own customer can be renamed', async () => {
  const updated = await asAgent(SUB2, () => Customers.update(ids.compCust.toString(), { email: 'rajesh@example.com', name: 'Rajesh Kapadia' }, SUB2));
  assert.equal(updated.email, 'rajesh@example.com');
  await assert.rejects(() => asAgent(SUB2, () => Customers.update(ids.compCust.toString(), { name: 'Renamed' }, SUB2)), (e: { code?: string }) => e.code === 'CUSTOMER_FIELD_LOCKED');
  const own = await asAgent(SUB1, () => Customers.update(ids.sub1Cust.toString(), { name: 'Harshit R Kapadia' }, SUB1));
  assert.equal(own.name, 'Harshit R Kapadia');
  await assert.rejects(() => asAgent(SUB1, () => Customers.update(ids.compCust.toString(), { email: 'x@example.com' }, SUB1)), /Customer not found/);
});

test('agents: premium, insurer and policyholder of a policy are locked; other corrections are fine', async () => {
  const p = await asAgent(SUB1, () => Policies.getById(ids.p1.toString()));
  await asAgent(SUB1, () => Policies.update(ids.p1.toString(), { notes: 'Called the customer', premiumPaise: p.premiumPaise, insuranceCompanyId: ids.ergo.toString() }, SUB1));
  await assert.rejects(() => asAgent(SUB1, () => Policies.update(ids.p1.toString(), { premiumPaise: 1 }, SUB1)), (e: { code?: string }) => e.code === 'AGENT_FIELD_LOCKED');
  await assert.rejects(() => asAgent(SUB1, () => Policies.update(ids.p1.toString(), { insuranceCompanyId: ids.life.toString() }, SUB1)), (e: { code?: string }) => e.code === 'AGENT_FIELD_LOCKED');
  await assert.rejects(() => asAgent(SUB1, () => Policies.update(ids.p1.toString(), { newInsuranceCompany: 'Something New' }, SUB1)), (e: { code?: string }) => e.code === 'AGENT_FIELD_LOCKED');
  await assert.rejects(() => asAgent(SUB1, () => Policies.assignAgent(ids.p1.toString(), SUB2.toString(), SUB1)), (e: { code?: string }) => e.code === 'AGENT_CANNOT_ASSIGN');
});

// ---------- duplicates and merge ----------

test('duplicates: same full mobile + name is High; a masked mobile fitting the number is Medium; a name alone is Low', async () => {
  await asAdmin(async () => {
    const { Customer } = models.tenantModels();
    ids.dupA = (await Customer.create({ name: 'Meena Shah', phone: '9123456780', createdBy: admin }))._id;
    ids.dupB = (await Customer.create({ name: 'Meena Shah', phone: '+91 91234-56780', createdBy: admin }))._id;
    await Customer.create({ name: 'Meena Shah', phone: '9000012345', createdBy: admin });
  });
  const found = await asAdmin(() => Customers.duplicatesOf(ids.dupA.toString()));
  assert.equal(found.find((d) => d.id === ids.dupB.toString())?.confidence, 'High');
  assert.ok(found.some((d) => d.confidence === 'Low' && d.reasons[0].startsWith('Same name only')));
  const masked = await asAdmin(() => Customers.checkDuplicates({ name: 'Meena Shah', phone: 'XXXXXX6780' }));
  assert.ok(masked.some((d) => d.id === ids.dupA.toString() && d.confidence === 'Medium'));
  const family = await asAdmin(() => Customers.checkDuplicates({ name: 'Rakesh Shah', phone: '9123456780' }));
  assert.ok(family.every((d) => d.confidence === 'Low'), 'the same mobile with another name (family members share numbers) is only Low');
  const missingEmail = await asAdmin(() => Customers.checkDuplicates({ name: 'Nobody Similar', phone: '' }));
  assert.equal(missingEmail.length, 0);
});

test('merge (confirmed): policies, family memberships and portal links move; the merged customer is removed and audited', async () => {
  await asAdmin(async () => {
    const { Policy } = models.tenantModels();
    const p = await Policy.create(policy('MERGE-1', ids.dupB));
    const g = await Groups.create({ name: 'Shah Family', members: [{ name: 'Meena Shah', relationship: 'Self', customerId: ids.dupB.toString() }] }, admin);
    await Portal.create(ids.dupB.toString(), { pin: '1234' }, admin);
    const r = await Customers.merge(ids.dupB.toString(), ids.dupA.toString(), admin);
    assert.equal(r.moved.policies, 1);
    assert.ok((await Policy.findById(p._id).lean())!.customerId.equals(ids.dupA));
    const fam = await Groups.get(String(g._id));
    assert.equal(String(fam.members[0].customerId), ids.dupA.toString());
    assert.equal((await Portal.list(ids.dupA.toString())).length, 1);
    await assert.rejects(() => Customers.getById(ids.dupB.toString()), /Customer not found/);
    assert.ok(await AuditLog.exists({ action: 'tenant.customer.merged', resourceId: ids.dupA.toString() }));
  });
  await assert.rejects(() => asAgent(SUB1, async () => perms.effectivePermissions('agent').includes('customers.delete') || Promise.reject(new Error('agents cannot merge'))), /agents cannot merge/);
});

// ---------- families across agents ----------

test('families: owned by the agent who created them; another agent can’t see or change them; names unique per owner', async () => {
  const g = await asAgent(SUB1, () => Groups.create({ name: "Kapadia's Family", members: [{ name: 'Harshit R Kapadia', relationship: 'Self', customerId: ids.sub1Cust.toString() }], policyIds: [ids.p1.toString()] }, SUB1));
  ids.fam = g._id as unknown as Types.ObjectId;
  assert.equal(g.owner?.name, 'Sub One');
  await assert.rejects(() => asAgent(SUB2, () => Groups.get(String(ids.fam))), /Family group not found/);
  await assert.rejects(() => asAgent(SUB2, () => Groups.addMember(String(ids.fam), { name: 'Intruder', relationship: 'Other' }, SUB2)), /Family group not found/);
  const sameName = await asAgent(SUB2, () => Groups.create({ name: "Kapadia's Family" }, SUB2));
  assert.ok(sameName._id, 'another agent may use the same name without learning about the first');
  assert.equal((await asAgent(MAIN, () => Groups.list({ page: 1, limit: 50, size: 'all' }))).total, 2, 'the main agent sees both sub-agents’ families');
  assert.ok((await asAdmin(() => Groups.list({ page: 1, limit: 50, size: 'all' }))).total >= 3, 'the company sees all');
  // An agent can link only their own customers and policies.
  await assert.rejects(() => asAgent(SUB1, () => Groups.addMember(String(ids.fam), { name: 'Rajesh Kapadia', relationship: 'Father', customerId: ids.compCust.toString() }, SUB1)), (e: { code?: string }) => e.code === 'CUSTOMER_NOT_FOUND');
  await assert.rejects(() => asAgent(SUB1, () => Groups.assignPolicy(String(ids.fam), ids.p2.toString(), SUB1)), /Policy not found/);
  // A family with another agent's policy: the agent sees only theirs (the rest is counted).
  await asAdmin(() => Groups.assignPolicy(String(ids.fam), ids.p2.toString(), admin));
  const seen = await asAgent(SUB1, () => Groups.get(String(ids.fam)));
  assert.deepEqual(seen.policies.map((p) => p.policyNumber), ['AG-P1']);
  assert.equal(seen.hiddenPolicies, 1);
  const all = await asAdmin(() => Groups.get(String(ids.fam)));
  assert.equal(all.policies.length, 2);
  // Self twice and duplicate members are still refused.
  await assert.rejects(() => asAgent(SUB1, () => Groups.addMember(String(ids.fam), { name: 'Second Self', relationship: 'Self' }, SUB1)), (e: { code?: string }) => e.code === 'DUPLICATE_MEMBER');
});

test('families: an agent never takes a policy out of the company’s family; reassigning a policy keeps the family owner', async () => {
  const companyFam = await asAdmin(() => Groups.create({ name: 'Company Household', policyIds: [] }, admin));
  await asAdmin(() => Groups.removePolicy(String(ids.fam), ids.p1.toString(), admin));
  await asAdmin(() => Groups.assignPolicy(String(companyFam._id), ids.p1.toString(), admin));
  await assert.rejects(() => asAgent(SUB1, () => Groups.assignPolicy(String(ids.fam), ids.p1.toString(), SUB1)), (e: { code?: string }) => e.code === 'POLICY_IN_OTHER_FAMILY');
  await asAdmin(() => Policies.assignAgent(ids.p1.toString(), SUB2.toString(), admin));
  const fam = await asAdmin(() => Groups.get(String(ids.fam)));
  assert.equal(fam.owner?.name, 'Sub One', 'ownership is not moved by the reassignment');
});

// ---------- customer portal ----------

test('portal: the PIN opens only that customer’s policies in that company; wrong PINs lock; revoked links stop', async () => {
  const created = await asAgent(SUB2, () => Portal.create(ids.compCust.toString(), { pin: '4321' }, SUB2));
  const token = created.url.split('/portal/')[1];
  await assert.rejects(() => asAgent(SUB1, () => Portal.create(ids.compCust.toString(), {}, SUB1)), /Customer not found/, 'not their customer');
  const session = await Portal.openSession(token, '4321');
  const view = await Portal.view(session.sessionToken);
  assert.deepEqual(view.policies.map((p) => p.policyNumber), ['AG-P2']);
  assert.equal(view.company, 'Company A');
  assert.ok(!JSON.stringify(view).includes('AG-P1'), 'no other customer’s policies');
  for (let i = 0; i < 4; i++) await assert.rejects(() => Portal.openSession(token, '0000'), (e: { code?: string }) => e.code === 'PORTAL_WRONG_PIN');
  await assert.rejects(() => Portal.openSession(token, '0000'), (e: { code?: string }) => e.code === 'PORTAL_WRONG_PIN');
  await assert.rejects(() => Portal.openSession(token, '4321'), (e: { code?: string }) => e.code === 'PORTAL_LOCKED', 'locked even with the right PIN');
  const forged = `${B.toString()}${token.slice(24)}`;
  await assert.rejects(() => Portal.openSession(forged, '4321'), (e: { code?: string }) => e.code === 'PORTAL_LINK_INVALID', 'another company id in the token');
  await asAdmin(() => Portal.revoke(created.link._id, admin));
  await assert.rejects(() => Portal.view(session.sessionToken), (e: { code?: string }) => e.code === 'PORTAL_LINK_INVALID', 'a revoked link ends open sessions');
  assert.ok(await AuditLog.exists({ action: 'tenant.portal.created' }));
});

// ---------- Customer Book ----------

test('Customer Book: figures come from the records, within the member’s scope', async () => {
  const company = await asAdmin(() => Book.summary());
  const sub1 = await asAgent(SUB1, () => Book.summary());
  assert.ok(company.customers > sub1.customers);
  assert.equal(sub1.customers, 1);
  assert.ok(company.byGroup.some((g) => g.name === 'HDFC'), 'insurer groups through the company master');
  assert.ok(company.byType.some((t) => t.code === 'Health' && t.name === 'Health Insurance'));
  const unreachable = await asAdmin(async () => {
    await models.tenantModels().Customer.create({ name: 'Masked Number', phone: 'XXXXXX1234', createdBy: admin });
    return Book.directory({ page: 1, limit: 50, filter: 'unreachable', sort: 'name' });
  });
  assert.ok(unreachable.customers.some((c) => c.name === 'Masked Number' && !c.reachable));
  const byPolicyNo = await asAdmin(() => Book.directory({ page: 1, limit: 50, filter: 'all', sort: 'premium', search: 'AG-P2' }));
  assert.deepEqual(byPolicyNo.customers.map((c) => c.name), ['Rajesh Kapadia']);
  const agentSearch = await asAgent(SUB1, () => Book.directory({ page: 1, limit: 50, filter: 'all', sort: 'premium', search: 'AG-P2' }));
  assert.equal(agentSearch.total, 0, 'searching another agent’s policy number finds nothing');
});
