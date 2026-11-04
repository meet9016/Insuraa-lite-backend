/**
 * Phase 2 business rules (npm run test:unit): contact matching (masked mobiles), family groups and
 * recommendations, the Agent Master (sub-agents, hierarchy, PDF agent matching), follow-up lists,
 * and the removed policy status actions.
 *
 * Runs the services the way a request does (tenant context with the member's permissions and, for
 * an agent, their agent ids) on a throwaway in-memory MongoDB; never the database in .env.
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
let contact: typeof import('../../src/core/validation/contact.js');
let Membership: typeof import('../../src/modules/platform/memberships/membership.model.js').Membership;
let User: typeof import('../../src/modules/platform/users/user.model.js').User;
let Policies: typeof import('../../src/modules/tenant/policies/policy.service.js');
let Customers: typeof import('../../src/modules/tenant/customers/customer.service.js');
let FollowUps: typeof import('../../src/modules/tenant/followups/followUp.service.js');
let Groups: typeof import('../../src/modules/tenant/familyGroups/familyGroup.service.js');
let Match: typeof import('../../src/modules/tenant/familyGroups/familyMatch.service.js');
let Agents: typeof import('../../src/modules/tenant/agents/agent.service.js');
let AgentMatch: typeof import('../../src/modules/tenant/agents/agent.match.js');
let validation: typeof import('../../src/modules/tenant/policies/policy.validation.js');

const A = new Types.ObjectId();
const B = new Types.ObjectId();
const admin = new Types.ObjectId();
const adminB = new Types.ObjectId();
const loginAgent = new Types.ObjectId();
const ids: Record<string, Types.ObjectId> = {};
const inviter = () => ({ userId: admin, role: 'owner' as const, name: 'Owner A', actorKind: 'user' as const });

/** Runs fn as an owner of the company, like tenantContext does. */
const asOwner = <T>(tenantId: Types.ObjectId, user: Types.ObjectId, fn: () => Promise<T>) =>
  ctx.runWithContext({ tenantId, userId: user, models: models.legacyModels(), permissions: perms.effectivePermissions('owner') }, async () => await fn());
const asAdmin = <T>(fn: () => Promise<T>) => asOwner(A, admin, fn);
/** Runs fn as an agent (agentIds: themselves + their sub-agents, as tenantContext computes them). */
const asAgent = <T>(agentId: Types.ObjectId, fn: () => Promise<T>, team: Types.ObjectId[] = []) =>
  ctx.runWithContext({ tenantId: A, userId: agentId, models: models.legacyModels(), permissions: perms.effectivePermissions('agent'), agentId, agentIds: [agentId, ...team] }, async () => await fn());
const inFuture = (days = 2) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const listQuery = { page: 1, limit: 50 } as const;

const policy = (n: string, customerId: Types.ObjectId, extra: Record<string, unknown> = {}) => ({
  policyNumber: n, customerId, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 50_000_000, premiumPaise: 3_000_000, netPremiumPaise: 2_542_400,
  premiumFrequency: 'Yearly', startDate: new Date('2026-04-01'), endDate: new Date('2027-03-31'), status: 'Active', createdBy: admin, updatedBy: admin, ...extra,
});

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_crm_phase2_test'),
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    PROVISIONING_MODE: 'off',
    EMAIL_TRANSPORT: 'disabled',
  });
  ctx = await import('../../src/core/context/requestContext.js');
  models = await import('../../src/core/db/tenantModels.js');
  perms = await import('../../src/modules/platform/memberships/permissions.js');
  contact = await import('../../src/core/validation/contact.js');
  ({ Membership } = await import('../../src/modules/platform/memberships/membership.model.js'));
  ({ User } = await import('../../src/modules/platform/users/user.model.js'));
  Policies = await import('../../src/modules/tenant/policies/policy.service.js');
  Customers = await import('../../src/modules/tenant/customers/customer.service.js');
  FollowUps = await import('../../src/modules/tenant/followups/followUp.service.js');
  Groups = await import('../../src/modules/tenant/familyGroups/familyGroup.service.js');
  Match = await import('../../src/modules/tenant/familyGroups/familyMatch.service.js');
  Agents = await import('../../src/modules/tenant/agents/agent.service.js');
  AgentMatch = await import('../../src/modules/tenant/agents/agent.match.js');
  validation = await import('../../src/modules/tenant/policies/policy.validation.js');
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  await ctx.runAsPlatform(async () => {
    for (const model of Object.values(models.legacyModels())) await model.syncIndexes();
    await Membership.syncIndexes();
  });
  await mongoose.connection.collection('tenants').insertMany([
    { _id: A, name: 'Company A', slug: 'company-a', usage: { users: 2 }, lifecycle: { state: 'ACTIVE_PAID' } },
    { _id: B, name: 'Company B', slug: 'company-b', usage: { users: 1 }, lifecycle: { state: 'ACTIVE_PAID' } },
  ] as never[]);
  for (const [id, name] of [[admin, 'Owner A'], [adminB, 'Owner B'], [loginAgent, 'Login Agent']] as const) {
    await User.create({ _id: id, name, email: `${name.replace(/\s/g, '').toLowerCase()}@x.in`, password: 'password123', phone: id === loginAgent ? '9898989898' : undefined });
  }
  await Membership.create([
    { userId: admin, tenantId: A, role: 'owner', status: 'active' },
    { userId: adminB, tenantId: B, role: 'owner', status: 'active' },
    { userId: loginAgent, tenantId: A, role: 'agent', status: 'active' },
  ]);

  // Kapadia household in Company A: different policyholders, insurers and numbers.
  await asAdmin(async () => {
    const { Customer, Policy } = models.tenantModels();
    const father = await Customer.create({ name: 'Rajesh Kapadia', phone: '9876543210', createdBy: admin });
    const son = await Customer.create({ name: 'Harshit Kapadia', phone: '+91 98765-43210', createdBy: admin }); // same number, other format
    const mother = await Customer.create({ name: 'Meena Kapadia', phone: '9123456789', email: 'meena@example.com', createdBy: admin });
    const stranger = await Customer.create({ name: 'Anil Kapadia', phone: '9000000001', createdBy: admin }); // surname only
    Object.assign(ids, { father: father._id, son: son._id, mother: mother._id, stranger: stranger._id });
    ids.pA = (await Policy.create(policy('FAM-A', father._id, { insuredPersons: [{ name: 'Rajesh Kapadia', relationship: 'Self' }, { name: 'Meena Kapadia', relationship: 'Spouse' }] })))._id;
    ids.pB = (await Policy.create(policy('FAM-B', son._id, { insurer: 'ICICI Lombard', insuredPersons: [{ name: 'Harshit Kapadia', relationship: 'Self' }, { name: 'Rajesh Kapadia', relationship: 'Father' }] })))._id;
    ids.pC = (await Policy.create(policy('FAM-C', mother._id, { type: 'Motor', insurer: 'HDFC Ergo' })))._id;
    ids.pX = (await Policy.create(policy('OTHER-1', stranger._id)))._id;
  });
  await asOwner(B, adminB, async () => {
    const { Customer } = models.tenantModels();
    ids.bCustomer = (await Customer.create({ name: 'Rajesh Kapadia', phone: '9876543210', createdBy: adminB }))._id;
  });
});

after(async () => {
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
});

// ---------- contact details ----------

test('mobile numbers: full ones normalised, masked ones keep only their visible digits', () => {
  assert.equal(contact.parseMobile('+91 98765-43210')!.digits, '9876543210');
  assert.equal(contact.parseMobile('09876543210')!.digits, '9876543210');
  const masked = contact.parseMobile('XXXXXX9901')!;
  assert.equal(masked.masked, true);
  assert.equal(masked.digits, null, 'a masked number is never a full number');
  assert.equal(masked.last4, '9901');
  assert.equal(contact.parseMobile('******9901')!.last4, '9901');
  const middle = contact.parseMobile('98XXXXXX05')!;
  assert.equal(middle.last4, null, 'only two digits visible at the end');
  assert.ok(contact.maskedFits(middle, '9812345605'));
  assert.ok(!contact.maskedFits(middle, '9712345605'));
  assert.ok(contact.maskedFits(masked, '9876549901'));
  assert.equal(contact.parseMobile(''), null);
  assert.equal(contact.parseEmail('ab****@gmail.com')!.email, null, 'masked email is not used');
  assert.ok(contact.sameName('Mr. Rajesh K. Kapadia', 'rajesh kapadia'));
  assert.ok(!contact.sameName('Rajesh Kapadia', 'Anil Kapadia'));
});

test('customers: the derived mobile keys are saved; a masked number never replaces a full one', async () => {
  const father = await asAdmin(() => Customers.getById(ids.father.toString()));
  assert.equal(father.phoneDigits, '9876543210');
  assert.equal(father.phoneLast4, '3210');
  const kept = await asAdmin(() => Customers.update(ids.father.toString(), { phone: 'XXXXXX3210' }));
  assert.equal(kept.phone, '9876543210', 'the full number is kept');
  const masked = await asAdmin(() => Customers.create({ name: 'Masked Person', phone: 'XXXXXX7777', status: 'Active' }, admin));
  assert.equal(masked.phoneMasked, true);
  assert.equal(masked.phoneDigits, null);
  const completed = await asAdmin(() => Customers.update(masked._id.toString(), { phone: '9000077777' }));
  assert.equal(completed.phoneDigits, '9000077777', 'a full number does replace a masked one');
});

// ---------- family groups ----------

test('a family holds several policies with different policyholders, insurers and numbers; insured persons are untouched', async () => {
  const g = await asAdmin(() =>
    Groups.create(
      {
        name: "Kapadia's Family",
        secondaryMobile: '9123456789',
        members: [
          { name: 'Rajesh Kapadia', relationship: 'Self', customerId: ids.father.toString() },
          { name: 'Harshit Kapadia', relationship: 'Son', customerId: ids.son.toString() },
          { name: 'Meena Kapadia', relationship: 'Wife', customerId: ids.mother.toString() },
          { name: 'Priya Kapadia', relationship: 'Daughter' }, // not a customer
        ],
        policyIds: [ids.pA.toString(), ids.pB.toString(), ids.pC.toString()],
      },
      admin
    )
  );
  ids.group = g._id as Types.ObjectId;
  assert.equal(g.policies.length, 3);
  assert.deepEqual(new Set(g.policies.map((p) => p.insurer)), new Set(['Star Health', 'ICICI Lombard', 'HDFC Ergo']));
  assert.equal(g.primaryContactName, 'Rajesh Kapadia', 'the member marked Self is the primary contact');
  assert.equal(g.members.find((m) => m.name === 'Priya Kapadia')?.customerId, null);
  const pB = await asAdmin(() => Policies.getById(ids.pB.toString()));
  assert.deepEqual(pB.insuredPersons?.map((p) => [p.name, p.relationship]), [['Harshit Kapadia', 'Self'], ['Rajesh Kapadia', 'Father']], 'insured persons are not changed');
  assert.equal(String(pB.customerId), String(ids.son), 'the policyholder is not changed');
  // Removing it from the family keeps the policy as it is.
  await asAdmin(() => Groups.removePolicy(ids.group.toString(), ids.pB.toString(), admin));
  const after = await asAdmin(() => Policies.getById(ids.pB.toString()));
  assert.equal(after.insuredPersons?.length, 2);
  await asAdmin(() => Groups.assignPolicy(ids.group.toString(), ids.pB.toString(), admin));
});

test('a family can be saved with a masked mobile (as printed on a PDF); it is only a weak hint', async () => {
  const v = await import('../../src/modules/tenant/familyGroups/familyGroup.validation.js');
  assert.ok(v.createFamilyGroupSchema.safeParse({ name: 'Masked Family', primaryContactMobile: 'XXXXXX5365' }).success);
  assert.ok(v.createFamilyGroupSchema.safeParse({ name: 'Masked Family', primaryContactMobile: 'XXXXXXXX05' }).success === false, 'fewer than 4 digits shown');
  assert.ok(!v.createFamilyGroupSchema.safeParse({ name: 'Bad', primaryContactMobile: 'abc123' }).success);
  const g = await asAdmin(() => Groups.create({ name: 'Masked Family', primaryContactMobile: 'XXXXXX5365' }, admin));
  assert.equal(g.primaryContactMobile, 'XXXXXX5365', 'kept as printed');
  const raw = await asAdmin(() => models.tenantModels().FamilyGroup.findById(g._id).lean());
  assert.deepEqual(raw!.phoneKeys, [], 'never used as a full number');
  await asAdmin(() => Groups.remove(String(g._id), admin));
});

test('family members: duplicates refused (same customer, same name + date of birth), primary contact can change', async () => {
  await assert.rejects(() => asAdmin(() => Groups.addMember(ids.group.toString(), { name: 'R Kapadia', relationship: 'Other', customerId: ids.father.toString() }, admin)), (e: { code?: string }) => e.code === 'DUPLICATE_MEMBER');
  await assert.rejects(() => asAdmin(() => Groups.addMember(ids.group.toString(), { name: 'priya  kapadia', relationship: 'Sister' }, admin)), (e: { code?: string }) => e.code === 'DUPLICATE_MEMBER');
  const g = await asAdmin(() => Groups.get(ids.group.toString()));
  const son = g.members.find((m) => m.name === 'Harshit Kapadia')!;
  const updated = await asAdmin(() => Groups.setPrimaryMember(ids.group.toString(), son._id.toString(), admin));
  assert.equal(String(updated.primaryMemberId), String(son._id));
  assert.equal(updated.primaryContactName, 'Harshit Kapadia');
  const summary = await asAdmin(() => Groups.summary());
  assert.equal(summary.families, 1);
  assert.equal(summary.members, 4);
  assert.equal(summary.linkedPolicies, 3);
});

test('recommendations: the same mobile (any format) or an existing member is a strong match', async () => {
  const byMobile = await asAdmin(() => Match.suggestGroups({ people: [{ name: 'Someone New', role: 'policyholder' }], mobile: '98765 43210' }));
  assert.equal(byMobile[0]?.name, "Kapadia's Family");
  assert.equal(byMobile[0].confidence, 'High');
  assert.ok(byMobile[0].reasons.some((r) => r.strength === 'strong' && /Same mobile/.test(r.text)));
  const byCustomer = await asAdmin(() => Match.suggestGroups({ customerIds: [ids.mother.toString()] }));
  assert.equal(byCustomer[0]?.confidence, 'High');
  const byEmail = await asAdmin(() => Match.suggestGroups({ email: 'MEENA@example.com' }));
  assert.equal(byEmail[0]?.confidence, 'High', 'missing / other emails are fine; the same email matches');
});

test('recommendations: a masked mobile is only a supporting hint; with an insured member it is Medium, never High', async () => {
  const maskedOnly = await asAdmin(() => Match.suggestGroups({ mobile: 'XXXXXX3210' }));
  assert.equal(maskedOnly[0]?.confidence, 'Low');
  assert.ok(maskedOnly[0].reasons.some((r) => r.text === 'Same last four mobile digits: 3210.'));
  const withMember = await asAdmin(() =>
    Match.suggestGroups({ people: [{ name: 'Harshit Kapadia', role: 'policyholder' }, { name: 'Rajesh Kapadia', relationship: 'Father', role: 'insured' }], mobile: 'XXXXXX3210' })
  );
  assert.equal(withMember[0]?.confidence, 'Medium', 'two named members + the masked hint: supporting signals only');
  assert.ok(withMember[0].reasons.every((r) => r.strength !== 'strong'));
  const notFitting = await asAdmin(() => Match.suggestGroups({ mobile: 'XXXXXX1111' }));
  assert.equal(notFitting.length, 0, 'digits that fit no family number suggest nothing');
});

test('recommendations: a common surname alone is never suggested; other companies are never searched', async () => {
  const surname = await asAdmin(() => Match.suggestGroups({ people: [{ name: 'Anil Kapadia', role: 'policyholder' }], mobile: '9000000001' }));
  assert.equal(surname.length, 0, 'weak signals alone are not suggestions');
  const otherCompany = await asOwner(B, adminB, () => Match.suggestGroups({ mobile: '9876543210', customerIds: [ids.bCustomer.toString()] }));
  assert.equal(otherCompany.length, 0, "Company B never sees Company A's families");
});

test('suggestions for a family: people insured on its policies and policies of its members', async () => {
  await asAdmin(async () => {
    const { Policy } = models.tenantModels();
    ids.pD = (await Policy.create(policy('FAM-D', ids.son, { type: 'Life', insurer: 'LIC', insuredPersons: [{ name: 'Harshit Kapadia', relationship: 'Self' }, { name: 'Dev Kapadia', relationship: 'Son' }] })))._id;
  });
  const s = await asAdmin(() => Match.suggestForGroup(ids.group.toString()));
  assert.ok(s.policies.some((p) => p.policyNumber === 'FAM-D'), "another policy of a member's customer");
  assert.ok(!s.people.some((p) => p.name === 'Rajesh Kapadia'), 'members are not suggested again');
  const fromPeople = await asAdmin(() => Match.suggestForPeople([ids.son.toString()]));
  assert.ok(fromPeople.people.some((p) => p.name === 'Rajesh Kapadia' && p.confidence === 'High'), 'insured as Father on a policy of the customer');
  assert.ok(fromPeople.people.some((p) => p.name === 'Rajesh Kapadia' && p.reasons.some((r) => /Same mobile/.test(r))), 'and the same mobile number');
});

test('suggested households: shared full mobile or several insured people; Ignore hides one until it changes', async () => {
  const proposals = await asAdmin(() => Match.discoverHouseholds());
  const kapadia = proposals.find((p) => p.policies.some((x) => x.policyNumber === 'FAM-D'));
  assert.ok(kapadia, 'the unlinked policy insuring two people is proposed');
  assert.equal(kapadia!.kind, 'existing', 'its customer is already in a family: add to it');
  assert.ok(!proposals.some((p) => p.customers.some((c) => c.name === 'Anil Kapadia')), 'surname only: not proposed');
  await asAdmin(() => Match.ignoreHousehold(kapadia!.key, kapadia!.ignoreIds));
  const after = await asAdmin(() => Match.discoverHouseholds());
  assert.ok(!after.some((p) => p.key === kapadia!.key), 'ignored');
  const nothingLinked = await asAdmin(() => Policies.getById(ids.pD.toString()));
  assert.equal(nothingLinked.familyGroupId ?? null, null, 'suggestions never link anything');
});

// ---------- Agent Master ----------

test('Create Sub-Agent: a record without a login, assignable at once; agent codes are unique', async () => {
  const main = await asAdmin(() => Agents.create({ firstName: 'Harshit', lastName: 'Kapadia', contactEmail: 'harshit@agency.in', workPhone: '9909929293', pincode: '395003', agentCode: 'AG001', sendInvite: false }, inviter()));
  ids.mainAgent = new Types.ObjectId(main.userId);
  assert.equal(main.login, 'none');
  assert.equal(main.status, 'active');
  assert.equal(main.name, 'Harshit Kapadia');
  const sub = await asAdmin(() => Agents.create({ firstName: 'Sunil', lastName: 'Shah', workPhone: '9811122233', agentCode: 'AG002', parentAgentId: main.userId, sendInvite: false }, inviter()));
  ids.subAgent = new Types.ObjectId(sub.userId);
  assert.equal(sub.parent?.name, 'Harshit Kapadia');
  await assert.rejects(() => asAdmin(() => Agents.create({ firstName: 'Dup', agentCode: 'ag001', sendInvite: false }, inviter())), (e: { code?: string }) => e.code === 'DUPLICATE');
  const assigned = await asAdmin(() => Policies.assignAgent(ids.pX.toString(), sub.userId, admin));
  assert.equal(assigned.agent?.name, 'Sunil Shah');
  const options = await asAdmin(() => Agents.options());
  assert.ok(options.some((o) => o.name === 'Sunil Shah' && o.parentName === 'Harshit Kapadia'));
  assert.ok(options.some((o) => o.name === 'Login Agent'), 'agents who joined by invitation are listed too');
});

test('hierarchy: no self-parent, a sub-agent cannot be a parent, an agent with sub-agents cannot get a parent', async () => {
  await assert.rejects(() => asAdmin(() => Agents.updateProfile(ids.mainAgent.toString(), { parentAgentId: ids.mainAgent.toString() }, admin)), (e: { code?: string }) => e.code === 'INVALID_PARENT');
  await assert.rejects(() => asAdmin(() => Agents.create({ firstName: 'Third', parentAgentId: ids.subAgent.toString(), sendInvite: false }, inviter())), (e: { code?: string }) => e.code === 'INVALID_PARENT');
  await assert.rejects(() => asAdmin(() => Agents.updateProfile(ids.mainAgent.toString(), { parentAgentId: loginAgent.toString() }, admin)), (e: { code?: string }) => e.code === 'INVALID_PARENT');
  await assert.rejects(() => asOwner(B, adminB, () => Agents.create({ firstName: 'X', parentAgentId: ids.mainAgent.toString(), sendInvite: false }, { ...inviter(), userId: adminB })), (e: { code?: string }) => e.code === 'AGENT_NOT_FOUND');
});

test('visibility: a sub-agent sees only their policies; their parent also sees them (policies.team); the admin sees all', async () => {
  await asAdmin(() => Policies.assignAgent(ids.pC.toString(), ids.mainAgent.toString(), admin));
  const subSees = await asAgent(ids.subAgent, () => Policies.list(listQuery));
  assert.deepEqual(subSees.policies.map((p) => p.policyNumber), ['OTHER-1']);
  await assert.rejects(() => asAgent(ids.subAgent, () => Policies.getById(ids.pC.toString())), /Policy not found/);
  const parentSees = await asAgent(ids.mainAgent, () => Policies.list(listQuery), [ids.subAgent]);
  assert.deepEqual(parentSees.policies.map((p) => p.policyNumber).sort(), ['FAM-C', 'OTHER-1']);
  const parentOwnOnly = await asAgent(ids.mainAgent, () => Policies.list(listQuery));
  assert.deepEqual(parentOwnOnly.policies.map((p) => p.policyNumber), ['FAM-C'], 'without policies.team: own policies only');
  assert.ok(perms.effectivePermissions('agent').includes('policies.team'), 'on by default for agents');
  assert.ok(!perms.effectivePermissions('agent', [], ['policies.team']).includes('policies.team'), 'an admin can turn it off');
  const all = await asAdmin(() => Policies.list(listQuery));
  assert.ok(all.total >= 5);
  const dash = await asAgent(ids.mainAgent, () => Agents.myDashboard(), [ids.subAgent]);
  assert.equal(dash.policies.total, 2);
  assert.equal(dash.policies.mine, 1);
  assert.equal(dash.policies.team, 1);
  assert.equal(dash.subAgents, 1);
});

test('PDF agent matching: code first (pre-selected), name only suggested, ambiguous names not pre-selected', async () => {
  const byCode = await asAdmin(() => AgentMatch.suggestAgents({ name: 'H. Kapadia', code: ' ag001 ', phone: null }));
  assert.equal(byCode.candidates[0]?.name, 'Harshit Kapadia');
  assert.equal(byCode.candidates[0].confidence, 'High');
  assert.equal(byCode.autoAgentId, ids.mainAgent.toString());
  const byPhone = await asAdmin(() => AgentMatch.suggestAgents({ phone: '+91 98111 22233' }));
  assert.equal(byPhone.autoAgentId, ids.subAgent.toString());
  const byName = await asAdmin(() => AgentMatch.suggestAgents({ name: 'Mr Sunil Shah' }));
  assert.equal(byName.candidates[0]?.name, 'Sunil Shah');
  assert.equal(byName.candidates[0].confidence, 'Low');
  assert.equal(byName.autoAgentId, null, 'a name alone is never pre-selected');
  await asAdmin(() => Agents.create({ firstName: 'Sunil', lastName: 'Shah', workPhone: '9822233344', sendInvite: false }, inviter()));
  const twoNames = await asAdmin(() => AgentMatch.suggestAgents({ name: 'Sunil Shah' }));
  assert.equal(twoNames.candidates.length, 2, 'both possible agents are shown');
  assert.equal(twoNames.autoAgentId, null);
  const nothing = await asAdmin(() => AgentMatch.suggestAgents({}));
  assert.deepEqual(nothing.candidates, []);
  const unknown = await asAdmin(() => AgentMatch.suggestAgents({ name: 'Nobody Known', code: 'ZZ999' }));
  assert.deepEqual(unknown.candidates, [], 'not found: the user can create a sub-agent');
  const otherCompany = await asOwner(B, adminB, () => AgentMatch.suggestAgents({ code: 'AG001' }));
  assert.deepEqual(otherCompany.candidates, [], "another company's agents are never matched");
});

test('deactivated sub-agent: cannot be given policies; delete only an unused record', async () => {
  const spare = await asAdmin(() => Agents.create({ firstName: 'Spare', lastName: 'Agent', sendInvite: false }, inviter()));
  await asAdmin(() => Agents.setStatus(spare.userId, 'inactive', admin));
  await assert.rejects(() => asAdmin(() => Policies.assignAgent(ids.pD.toString(), spare.userId, admin)), (e: { code?: string }) => e.code === 'AGENT_INACTIVE');
  await assert.rejects(() => asAdmin(() => Agents.remove(ids.subAgent.toString(), admin)), (e: { code?: string }) => e.code === 'AGENT_HAS_RECORDS');
  await assert.rejects(() => asAdmin(() => Agents.remove(loginAgent.toString(), admin)), (e: { code?: string }) => e.code === 'AGENT_HAS_LOGIN');
  await asAdmin(() => Agents.remove(spare.userId, admin));
  await assert.rejects(() => asAdmin(() => Agents.get(spare.userId)), /Agent not found/);
});

test('login invitation for a sub-agent: one pending invitation, linked to the record', async () => {
  const withInvite = await asAdmin(() => Agents.invite(ids.subAgent.toString(), 'sunil@agency.in', inviter()));
  assert.equal(withInvite.login, 'invited');
  assert.equal(withInvite.invitedEmail, 'sunil@agency.in');
  await assert.rejects(() => asAdmin(() => Agents.invite(ids.subAgent.toString(), 'sunil@agency.in', inviter())), (e: { code?: string }) => e.code === 'ALREADY_INVITED');
  await assert.rejects(() => asAdmin(() => Agents.invite(loginAgent.toString(), undefined, inviter())), (e: { code?: string }) => e.code === 'ALREADY_MEMBER');
});

// ---------- follow-ups ----------

test('follow-up lists never overlap: overdue (time passed), today (later today), pending (tomorrow on)', async () => {
  const { FollowUp } = models.legacyModels();
  const now = Date.now();
  const today = FollowUps.indiaToday(new Date(now));
  const mk = (dueAt: Date, status = 'Pending') => ctx.runWithContext({ tenantId: A }, () => FollowUp.create({ policyId: ids.pA, dueAt, status, createdBy: admin, updatedBy: admin }));
  const past = await mk(new Date(now - 3_600_000));
  const laterToday = today.end.getTime() - now > 120_000 ? await mk(new Date(Math.min(now + 60_000 * 30, today.end.getTime() - 60_000))) : null;
  const tomorrow = await mk(new Date(today.end.getTime() + 3_600_000));
  const done = await mk(new Date(now - 7_200_000), 'Completed');
  const view = async (v: 'today' | 'pending' | 'overdue' | 'completed') => (await asAdmin(() => FollowUps.list({ ...listQuery, view: v }))).followUps.map((f) => String(f._id));
  const [overdue, todays, pending, completed] = await Promise.all([view('overdue'), view('today'), view('pending'), view('completed')]);
  assert.ok(overdue.includes(String(past._id)) && !todays.includes(String(past._id)) && !pending.includes(String(past._id)));
  if (laterToday) assert.ok(todays.includes(String(laterToday._id)) && !overdue.includes(String(laterToday._id)) && !pending.includes(String(laterToday._id)));
  assert.ok(pending.includes(String(tomorrow._id)) && !todays.includes(String(tomorrow._id)));
  assert.ok(completed.includes(String(done._id)) && !overdue.includes(String(done._id)), 'completed ones are never overdue');
  const counts = await asAdmin(() => FollowUps.followUpCounts());
  assert.equal(counts.overdue, overdue.length);
  assert.equal(counts.upcoming, pending.length);
});

test('follow-ups: type and priority; reschedule keeps them and the old schedule; calendar lists the events', async () => {
  const f = await asAdmin(() => FollowUps.create({ policyId: ids.pA.toString(), date: inFuture(3), time: '11:15', type: 'Renewal', priority: 'High', notes: 'Renewal quote' }, admin));
  assert.equal(f.type, 'Renewal');
  assert.equal(f.priority, 'High');
  const moved = await asAdmin(() => FollowUps.reschedule(String(f._id), { date: inFuture(4), time: '12:00' }, admin));
  assert.equal(moved.type, 'Renewal');
  assert.equal(moved.priority, 'High');
  const history = await asAdmin(() => FollowUps.list({ ...listQuery, view: 'all', policyId: ids.pA.toString() }));
  const old = history.followUps.find((x) => String(x._id) === String(f._id))!;
  assert.equal(old.status, 'Rescheduled', 'the old schedule is kept');
  assert.equal(String(old.rescheduledToId), String(moved._id));
  const byType = await asAdmin(() => FollowUps.list({ ...listQuery, view: 'open', type: 'Renewal' }));
  assert.ok(byType.followUps.every((x) => x.type === 'Renewal'));
  const month = inFuture(4).slice(0, 7);
  const cal = await asAdmin(() => FollowUps.calendar(month));
  assert.ok(cal.events.some((e) => String(e._id) === String(moved._id)), 'the new date is on the calendar');
  assert.ok(!cal.events.some((e) => String(e._id) === String(f._id)), 'the rescheduled one is not shown twice');
  const agentCal = await asAgent(ids.subAgent, () => FollowUps.calendar(month));
  assert.equal(agentCal.events.length, 0, "agents don't see follow-ups of others' policies");
});

// ---------- removed policy actions ----------

test('policy status: only "activate a draft" remains; Lapsed / Cancelled cannot be set; existing statuses are kept', async () => {
  assert.equal(validation.policyStatusSchema.safeParse({ status: 'Cancelled' }).success, false);
  assert.equal(validation.policyStatusSchema.safeParse({ status: 'Lapsed' }).success, false);
  assert.equal(validation.policyStatusSchema.safeParse({ status: 'Active' }).success, true);
  await assert.rejects(() => asAdmin(() => Policies.changeStatus(ids.pA.toString(), 'Cancelled' as never, admin)), (e: { code?: string }) => e.code === 'INVALID_TRANSITION');
  await assert.rejects(() => asAdmin(() => Policies.changeStatus(ids.pA.toString(), 'Lapsed' as never, admin)), (e: { code?: string }) => e.code === 'INVALID_TRANSITION');
  const draft = await asAdmin(async () => (await models.tenantModels().Policy.create(policy('DRAFT-1', ids.father, { status: 'Draft' })))._id);
  const activated = await asAdmin(() => Policies.changeStatus(draft.toString(), 'Active', admin));
  assert.equal(activated.status, 'Active');
  const lapsed = await asAdmin(async () => (await models.tenantModels().Policy.create(policy('OLD-LAPSED', ids.father, { status: 'Lapsed' })))._id);
  const kept = await asAdmin(() => Policies.getById(lapsed.toString()));
  assert.equal(kept.status, 'Lapsed', 'older records keep their status');
});
