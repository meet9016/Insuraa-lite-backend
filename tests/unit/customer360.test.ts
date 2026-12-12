/**
 * Customer 360, group codes, agency files and the premium calendar (npm run test:unit).
 *
 * Runs the services the way a request does (tenant context, permissions, agent ids) on a throwaway
 * in-memory MongoDB. Scenario: Company A with two agents (AG1, AG2) who share one customer through
 * different policies; Company B apart.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { PDFDocument } from 'pdf-lib';

let rs: MongoMemoryReplSet;
let tmp: string;
let ctx: typeof import('../../src/core/context/requestContext.js');
let models: typeof import('../../src/core/db/tenantModels.js');
let perms: typeof import('../../src/modules/platform/memberships/permissions.js');
let Customers: typeof import('../../src/modules/tenant/customers/customer.service.js');
let Book: typeof import('../../src/modules/tenant/customers/customerBook.service.js');
let CustomerGroups: typeof import('../../src/modules/tenant/customers/customerGroup.service.js');
let Timeline: typeof import('../../src/modules/tenant/customers/customerTimeline.service.js');
let Groups: typeof import('../../src/modules/tenant/familyGroups/familyGroup.service.js');
let Notes: typeof import('../../src/modules/tenant/customerNotes/customerNote.service.js');
let Files: typeof import('../../src/modules/tenant/customerFiles/customerFile.service.js');
let Storage: typeof import('../../src/modules/tenant/vault/vault.storage.js');
let Renewals: typeof import('../../src/modules/tenant/renewals/renewal.service.js');
let Rules: typeof import('../../src/modules/tenant/renewals/renewal.rules.js');
let Receipts: typeof import('../../src/modules/tenant/premiumReceipts/premiumReceipt.service.js');
let Bulk: typeof import('../../src/modules/tenant/renewals/renewalBulk.service.js');
let FollowUps: typeof import('../../src/modules/tenant/followups/followUp.service.js');
let Email: typeof import('../../src/modules/platform/email/email.service.js');
let Policies: typeof import('../../src/modules/tenant/policies/policy.service.js');

const A = new Types.ObjectId();
const B = new Types.ObjectId();
const owner = new Types.ObjectId();
const staff = new Types.ObjectId();
const ownerB = new Types.ObjectId();
const AG1 = new Types.ObjectId();
const AG2 = new Types.ObjectId();

const as = <T>(tenantId: Types.ObjectId, user: Types.ObjectId, role: 'owner' | 'staff' | 'viewer', fn: () => Promise<T>) =>
  ctx.runWithContext({ tenantId, userId: user, models: models.legacyModels(), permissions: perms.effectivePermissions(role) }, async () => await fn());
const asOwner = <T>(fn: () => Promise<T>) => as(A, owner, 'owner', fn);
const asB = <T>(fn: () => Promise<T>) => as(B, ownerB, 'owner', fn);
const asAgent = <T>(id: Types.ObjectId, fn: () => Promise<T>) =>
  ctx.runWithContext({ tenantId: A, userId: id, models: models.legacyModels(), permissions: perms.effectivePermissions('agent'), agentId: id, agentIds: [id] }, async () => await fn());
const ownerActor = { userId: owner, role: 'owner' as const };
const staffActor = { userId: staff, role: 'staff' as const };
const agentActor = (id: Types.ObjectId) => ({ userId: id, role: 'agent' as const });

const today = () => new Date(new Date().toISOString().slice(0, 10));
const day = (offset: number) => new Date(today().getTime() + offset * 86_400_000);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const fyOf = (d: Date) => {
  const a = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return `${a}-${String((a + 1) % 100).padStart(2, '0')}`;
};
let n = 0;
const newPolicy = (customerId: Types.ObjectId, extra: Record<string, unknown> = {}) =>
  models.tenantModels().Policy.create({
    policyNumber: `POL${++n}`, customerId, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 50_000_000, premiumPaise: 3_000_000,
    premiumFrequency: 'Yearly', startDate: day(-355), endDate: day(10), status: 'Active', createdBy: owner, updatedBy: owner, ...extra,
  });
const newCustomer = (name: string, extra: Record<string, unknown> = {}) => models.tenantModels().Customer.create({ name, phone: `98${String(10_000_000 + ++n)}`, createdBy: owner, ...extra });
const q = (extra: Record<string, unknown> = {}) => ({ page: 1, limit: 50, filter: 'all', sort: 'name', ...extra }) as never;
const tl = (extra: Record<string, unknown> = {}) => ({ page: 1, limit: 100, ...extra }) as never;
const rq = (extra: Record<string, unknown> = {}) => ({ fy: fyOf(day(10)), kind: 'renewal', sortDir: 'asc', page: 1, limit: 100, ...extra }) as never;
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
const status = (s: number) => (e: unknown) => (e as { statusCode?: number }).statusCode === s;

before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'c360-'));
  Object.assign(process.env, { NODE_ENV: 'test', APP_ENV: 'test', PLATFORM_MONGODB_URI: rs.getUri('insuraa_platform_c360_test'), CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), PROVISIONING_MODE: 'off', CUSTOMER_DOCUMENTS_DIR: path.join(tmp, 'docs') });
  ctx = await import('../../src/core/context/requestContext.js');
  models = await import('../../src/core/db/tenantModels.js');
  perms = await import('../../src/modules/platform/memberships/permissions.js');
  Customers = await import('../../src/modules/tenant/customers/customer.service.js');
  Book = await import('../../src/modules/tenant/customers/customerBook.service.js');
  CustomerGroups = await import('../../src/modules/tenant/customers/customerGroup.service.js');
  Timeline = await import('../../src/modules/tenant/customers/customerTimeline.service.js');
  Groups = await import('../../src/modules/tenant/familyGroups/familyGroup.service.js');
  Notes = await import('../../src/modules/tenant/customerNotes/customerNote.service.js');
  Files = await import('../../src/modules/tenant/customerFiles/customerFile.service.js');
  Storage = await import('../../src/modules/tenant/vault/vault.storage.js');
  Renewals = await import('../../src/modules/tenant/renewals/renewal.service.js');
  Rules = await import('../../src/modules/tenant/renewals/renewal.rules.js');
  Policies = await import('../../src/modules/tenant/policies/policy.service.js');
  Receipts = await import('../../src/modules/tenant/premiumReceipts/premiumReceipt.service.js');
  Bulk = await import('../../src/modules/tenant/renewals/renewalBulk.service.js');
  FollowUps = await import('../../src/modules/tenant/followups/followUp.service.js');
  Email = await import('../../src/modules/platform/email/email.service.js');
  await import('../../src/modules/platform/models.js');
  Storage.setVaultStore(new Storage.LocalVaultStore(path.join(tmp, 'docs')));
  await mongoose.connect(process.env.PLATFORM_MONGODB_URI!);
  models.legacyModels();
  await ctx.runAsPlatform(async () => {
    for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
  });
  await mongoose.connection.collection('tenants').insertMany([
    { _id: A, name: 'A', slug: 'a', usage: { users: 1, customers: 0 }, lifecycle: { state: 'ACTIVE_PAID' }, infra: { status: 'LEGACY_SHARED' } },
    { _id: B, name: 'B', slug: 'b', usage: { users: 1, customers: 0 }, lifecycle: { state: 'ACTIVE_PAID' }, infra: { status: 'LEGACY_SHARED' } },
  ] as never[]);
  await asOwner(async () => void (await models.tenantModels().StaffProfile.create([{ userId: AG1, isAgent: true, firstName: 'Agent', lastName: 'One', agentStatus: 'active', updatedBy: owner }, { userId: AG2, isAgent: true, firstName: 'Agent', lastName: 'Two', agentStatus: 'active', updatedBy: owner }])));
});

after(async () => {
  Storage.setVaultStore(null);
  await mongoose.disconnect();
  await rs.stop({ doCleanup: true, force: true });
  await fsp.rm(tmp, { recursive: true, force: true });
});

// ---------- codes ----------

test('records saved before codes existed get one, oldest first, without looking edited; companies count separately', async () => {
  const old = new Date('2024-01-01T00:00:00Z');
  const rows = [0, 1].map((i) => ({ _id: new Types.ObjectId(), tenantId: A, name: `Legacy ${i}`, phone: `900000000${i}`, status: 'Active', createdBy: owner, createdAt: new Date(old.getTime() + i * 1000), updatedAt: old }));
  await mongoose.connection.collection('customers').insertMany(rows as never[]);
  await asOwner(async () => {
    await Customers.list({ page: 1, limit: 10 } as never);
    const found = await models.tenantModels().Customer.find({ name: /^Legacy/ }).sort({ createdAt: 1 }).lean();
    assert.deepEqual(found.map((c) => c.code), ['CUS-1001', 'CUS-1002']);
    assert.ok(found.every((c) => c.updatedAt.getTime() === old.getTime()), 'updatedAt untouched');
    assert.equal((await newCustomer('New one')).code, 'CUS-1003');
  });
  await asB(async () => assert.equal((await newCustomer('B first')).code, 'CUS-1001'));
});

test('codes given at the same time are all different, and a deleted code is never reused', async () => {
  await asOwner(async () => {
    const made = await Promise.all(Array.from({ length: 12 }, (_, i) => newCustomer(`Parallel ${i}`)));
    assert.equal(new Set(made.map((c) => c.code)).size, 12);
    const last = made.map((c) => c.code!).sort().at(-1)!;
    await models.tenantModels().Customer.deleteMany({ name: /^Parallel/ });
    assert.ok((await newCustomer('After delete')).code! > last);
  });
});

// ---------- groups ----------

test('customers are grouped only by an explicit action; one group code, many members; search and filter find them', async () => {
  await asOwner(async () => {
    const [raj, neha, other] = [await newCustomer('Rajesh Patel'), await newCustomer('Neha Patel'), await newCustomer('Rajesh Patel')];
    const p = await newPolicy(raj._id);
    const g = await CustomerGroups.assign(raj._id.toString(), { newGroup: { name: 'Patel Family', groupType: 'Family' }, relationship: 'Self', movePolicies: true }, owner);
    assert.match(g.code!, /^GRP-\d+$/);
    assert.equal(g.members.length, 1, 'the same surname joins nobody');
    await CustomerGroups.assign(neha._id.toString(), { groupId: g._id.toString(), relationship: 'Wife', movePolicies: false }, owner);
    assert.equal((await models.tenantModels().Policy.findById(p._id).lean())!.familyGroupId!.toString(), g._id.toString());

    const bySearch = await Book.directory(q({ search: g.code }));
    assert.deepEqual(bySearch.customers.map((c) => c.name).sort(), ['Neha Patel', 'Rajesh Patel']);
    const byFilter = await Book.directory(q({ groupCode: g.code!.toLowerCase() }));
    assert.equal(byFilter.total, 2);
    const none = await Book.directory(q({ groupCode: 'none', search: 'Patel' }));
    assert.deepEqual(none.customers.map((c) => c._id), [other._id.toString()]);
    assert.ok(bySearch.customers.find((c) => c.name === 'Rajesh Patel')!.sameName, 'the same name elsewhere is flagged');
    assert.ok(!bySearch.customers.find((c) => c.name === 'Neha Patel')!.sameName);
    assert.equal((await Policies.list({ page: 1, limit: 10, sortDir: 'asc', search: g.code } as never)).total, 1, 'policy search by group code');
    const dup = (await Customers.duplicatesOf(other._id.toString())).find((d) => d.id === raj._id.toString())!;
    assert.equal(dup.group!.code, g.code);
    assert.equal(dup.code, raj.code);

    // Moving to another group leaves the first one; taking out keeps the customer and the policy.
    const second = await CustomerGroups.assign(raj._id.toString(), { newGroup: { name: 'Patel Traders', groupType: 'Business', code: 'PT-01' }, relationship: 'Other', movePolicies: true }, owner);
    assert.equal(second.code, 'PT-01');
    assert.deepEqual((await Groups.get(g._id.toString())).members.map((m) => m.name), ['Neha Patel']);
    assert.equal(second.combined.policies, 1);
    await CustomerGroups.leave(raj._id.toString(), second._id.toString(), true, owner);
    assert.equal((await models.tenantModels().Policy.findById(p._id).lean())!.familyGroupId, null);
    await assert.rejects(() => CustomerGroups.assign(raj._id.toString(), { newGroup: { name: 'Another', groupType: 'Family', code: 'PT-01' }, relationship: 'Self', movePolicies: false }, owner), code('DUPLICATE_CODE'));
  });
});

test('a person already listed in the group by name becomes that member instead of a second one', async () => {
  await asOwner(async () => {
    const g = await Groups.create({ name: 'Listed', members: [{ name: 'Kiran Joshi', relationship: 'Brother' }] } as never, owner);
    const kiran = await newCustomer('Kiran Joshi');
    const after = await CustomerGroups.assign(kiran._id.toString(), { groupId: g._id.toString(), relationship: 'Brother', movePolicies: false }, owner);
    assert.equal(after.members.length, 1);
    assert.equal(after.members[0].customerId!.toString(), kiran._id.toString());
  });
});

test('agents cannot type group codes or use a group they do not own', async () => {
  const { customer, group } = await asOwner(async () => {
    const customer = await newCustomer('Agent customer', { ownerAgentId: AG1 });
    return { customer, group: await Groups.create({ name: 'Company group' } as never, owner) };
  });
  await asAgent(AG1, async () => {
    await assert.rejects(() => CustomerGroups.assign(customer._id.toString(), { newGroup: { name: 'Mine', groupType: 'Family', code: 'GRP-9999' }, relationship: 'Self', movePolicies: false }, AG1), code('GROUP_CODE_LOCKED'));
    await assert.rejects(() => CustomerGroups.assign(customer._id.toString(), { groupId: group._id.toString(), relationship: 'Self', movePolicies: false }, AG1), status(404));
  });
});

// ---------- notes ----------

test('a note is saved with its author, shown on the timeline, edited with its history and only hidden when deleted', async () => {
  await asOwner(async () => {
    const c = await newCustomer('Note customer');
    const note = await Notes.create(c._id.toString(), { type: 'Phone Call', content: 'Asked for a premium comparison' }, staffActor);
    await assert.rejects(() => Notes.update(c._id.toString(), note._id, { content: 'changed' }, ownerActor), code('NOTE_NOT_YOURS'));
    const edited = await Notes.update(c._id.toString(), note._id, { content: 'Asked for two comparisons' }, staffActor);
    assert.ok(edited.editedAt);
    const row = await models.tenantModels().CustomerNote.findById(note._id).lean();
    assert.equal(row!.revisions[0].content, 'Asked for a premium comparison');
    const found = await Timeline.timeline(c._id.toString(), tl({ search: 'two comparisons' }));
    assert.equal(found.total, 1);
    assert.equal((await Timeline.timeline(c._id.toString(), tl({ noteType: 'Meeting' }))).total, 0);
    await Notes.remove(c._id.toString(), note._id, ownerActor);
    assert.equal((await Timeline.timeline(c._id.toString(), tl({ kinds: ['note'] }))).total, 0);
    assert.ok((await models.tenantModels().CustomerNote.findById(note._id).lean())!.deletedAt, 'kept for the audit');
  });
});

test('a date on a note: a real follow-up about the policy or the customer, a reminder without the permission; past dates and foreign policies refused', async () => {
  await asOwner(async () => {
    const [c, other] = [await newCustomer('Dates'), await newCustomer('Dates other')];
    const [p, foreign] = [await newPolicy(c._id), await newPolicy(other._id)];
    const id = c._id.toString();
    const withPolicy = await Notes.create(id, { type: 'Renewal Discussion', content: 'Call back', policyId: p._id.toString(), followUpDate: iso(day(3)) }, ownerActor);
    assert.equal(withPolicy.reminder, null);
    const f = await models.tenantModels().FollowUp.findOne({ policyId: p._id }).lean();
    assert.equal(f!.type, 'Renewal');
    const general = await Notes.create(id, { type: 'General', content: 'Visit', followUpDate: iso(day(3)) }, ownerActor);
    assert.equal(general.reminder, null);
    assert.equal(await models.tenantModels().FollowUp.countDocuments({ customerId: c._id }), 1);
    const reminder = await ctx.runWithContext({ ...ctx.getContext()!, permissions: ['customers.read', 'customers.update'] }, () => Notes.create(id, { type: 'General', content: 'Ask for PAN', followUpDate: iso(day(3)) }, ownerActor));
    assert.equal(reminder.reminder, 'open');
    assert.equal((await Book.profile(id)).reminders.length, 1);
    assert.equal((await Notes.completeReminder(id, reminder._id, ownerActor)).reminder, 'done');
    assert.equal((await Book.profile(id)).reminders.length, 0);
    await assert.rejects(() => Notes.create(id, { type: 'General', content: 'x', followUpDate: iso(day(-2)) }, ownerActor), code('FOLLOW_UP_IN_PAST'));
    await assert.rejects(() => Notes.create(id, { type: 'General', content: 'x', policyId: foreign._id.toString() }, ownerActor), code('POLICY_NOT_FOUND'));
  });
});

test('an agent sees only notes and files of their own policies, owned customers or their own making', async () => {
  const { c, p1, p2 } = await asOwner(async () => {
    const c = await newCustomer('Shared customer');
    const [p1, p2] = [await newPolicy(c._id, { agentId: AG1 }), await newPolicy(c._id, { agentId: AG2 })];
    const id = c._id.toString();
    await Notes.create(id, { type: 'General', content: 'internal company note' }, ownerActor);
    await Notes.create(id, { type: 'General', content: 'about p1', policyId: p1._id.toString() }, ownerActor);
    await Notes.create(id, { type: 'General', content: 'about p2', policyId: p2._id.toString() }, ownerActor);
    return { c, p1, p2 };
  });
  const id = c._id.toString();
  await asAgent(AG1, async () => {
    await Notes.create(id, { type: 'General', content: 'mine' }, agentActor(AG1));
    const seen = (await Timeline.timeline(id, tl({ kinds: ['note'] }))).events.map((e) => e.text).sort();
    assert.deepEqual(seen, ['about p1', 'mine']);
    await assert.rejects(() => Timeline.timeline(id, tl({ policyId: p2._id.toString() })), code('POLICY_NOT_FOUND'));
    await assert.rejects(() => Notes.create(id, { type: 'General', content: 'x', policyId: p2._id.toString() }, agentActor(AG1)), code('POLICY_NOT_FOUND'));
    const policyEvents = (await Timeline.timeline(id, tl({ kinds: ['policy'] }))).events;
    assert.ok(policyEvents.every((e) => e.policy!._id === p1._id.toString()));
  });
  await asAgent(AG2, async () => {
    const other = await asOwner(async () => newCustomer('Not theirs'));
    await assert.rejects(() => Timeline.timeline(other._id.toString(), tl()), status(404));
  });
});

test('another company never reaches notes, files, groups or renewals by id', async () => {
  const x = await asOwner(async () => {
    const c = await newCustomer('Isolated');
    const p = await newPolicy(c._id);
    const note = await Notes.create(c._id.toString(), { type: 'General', content: 'secret' }, ownerActor);
    const g = await CustomerGroups.assign(c._id.toString(), { newGroup: { name: 'Iso', groupType: 'Family' }, relationship: 'Self', movePolicies: false }, owner);
    await Renewals.setStage(p._id.toString(), { cycleEnd: iso(day(10)), stage: 'Contacted' }, owner);
    return { c: c._id.toString(), p: p._id.toString(), note: note._id, g: g._id.toString(), code: g.code! };
  });
  await asB(async () => {
    const actor = { userId: ownerB, role: 'owner' as const };
    for (const run of [
      () => Timeline.timeline(x.c, tl()),
      () => Notes.create(x.c, { type: 'General', content: 'x' }, actor),
      () => Notes.remove(x.c, x.note, actor),
      () => Files.list(x.c, {}),
      () => Groups.get(x.g),
      () => CustomerGroups.leave(x.c, x.g, false, ownerB),
      () => Renewals.ofPolicy(x.p),
      () => Renewals.setStage(x.p, { cycleEnd: iso(day(10)), stage: 'Lost' }, ownerB),
    ]) await assert.rejects(run as () => Promise<unknown>, status(404));
    assert.equal((await Book.directory(q({ search: x.code }))).total, 0);
    assert.equal((await Renewals.list(rq())).total, 0);
    // Their own note id under their own customer id is not enough either.
    const mine = await newCustomer('B customer');
    await assert.rejects(() => Notes.update(mine._id.toString(), x.note, { content: 'x' }, actor), status(404));
  });
});

// ---------- files ----------

const pdf = async (name: string) => {
  const doc = await PDFDocument.create();
  doc.addPage();
  const file = path.join(tmp, `${crypto.randomUUID()}.pdf`);
  await fsp.writeFile(file, await doc.save());
  return { path: file, originalname: name };
};

test('files: content checked, scanned, opened, attached to a note, hidden when deleted; a failed scan keeps nothing', async () => {
  await asOwner(async () => {
    const c = await newCustomer('Files');
    const id = c._id.toString();
    const f = await Files.upload(id, await pdf('pan card.pdf'), { category: 'KYC' }, ownerActor);
    assert.equal(f.name, 'pan card.pdf');
    assert.equal(JSON.stringify(await Files.list(id, {})).includes('storageKey'), false);
    const opened = await Files.open(id, f._id);
    assert.equal(opened.mimeType, 'application/pdf');
    // Nothing is read until asked (documentDelivery.ts); then the stored PDF comes back.
    const read = await opened.content.open();
    assert.equal(read!.status, 200);
    const first = (await read!.stream.toArray())[0] as Buffer;
    assert.equal(first.subarray(0, 5).toString(), '%PDF-');
    assert.match(opened.etag, /^"[A-Za-z0-9_-]{32}"$/);
    const note = await Notes.create(id, { type: 'General', content: 'got PAN', attachmentIds: [f._id] }, ownerActor);
    assert.equal(note.attachments[0]._id, f._id);
    const other = await newCustomer('Files other');
    await assert.rejects(() => Notes.create(other._id.toString(), { type: 'General', content: 'x', attachmentIds: [f._id] }, ownerActor), code('ATTACHMENT_NOT_FOUND'));
    await assert.rejects(() => Files.open(other._id.toString(), f._id), status(404));
    await assert.rejects(() => Files.remove(id, f._id, staffActor), code('FILE_NOT_YOURS'));
    await Files.remove(id, f._id, ownerActor);
    await assert.rejects(() => Files.open(id, f._id), status(404));

    const fake = path.join(tmp, 'fake.upload');
    await fsp.writeFile(fake, 'MZ not a pdf');
    await assert.rejects(() => Files.upload(id, { path: fake, originalname: 'x.pdf' }, { category: 'KYC' }, ownerActor), code('FILE_TYPE_NOT_ALLOWED'));
    Storage.setScanner({ name: 'down', scan: async () => 'error' });
    await assert.rejects(async () => Files.upload(id, await pdf('a.pdf'), { category: 'KYC' }, ownerActor), code('SCAN_UNAVAILABLE'));
    Storage.setScanner(null);
    assert.equal((await Files.list(id, {})).length, 0);
  });
});

test('policy PDFs are listed with the files, not copied; merging moves notes and files', async () => {
  await asOwner(async () => {
    const [from, into] = [await newCustomer('Merge from'), await newCustomer('Merge into')];
    await newPolicy(from._id, { documents: [{ documentId: 'a'.repeat(32), fileName: 'policy.pdf', sizeBytes: 10, sha256: 'b'.repeat(64), pages: 1, uploadedAt: new Date(), uploadedBy: owner }] });
    const f = await Files.upload(from._id.toString(), await pdf('kyc.pdf'), { category: 'KYC' }, ownerActor);
    await Notes.create(from._id.toString(), { type: 'General', content: 'kept', attachmentIds: [f._id] }, ownerActor);
    assert.deepEqual((await Files.list(from._id.toString(), {})).map((x) => x.source).sort(), ['file', 'policy']);
    await Customers.merge(from._id.toString(), into._id.toString(), owner);
    assert.equal((await Files.list(into._id.toString(), {})).length, 2);
    assert.ok(await (await Files.open(into._id.toString(), f._id)).content.open(), 'opens under the merged customer');
    assert.ok((await Timeline.timeline(into._id.toString(), tl())).events.some((e) => e.text === 'kept'));
  });
});

// ---------- renewals ----------

test('stage shown: from the date until someone works on it; an outcome always wins', () => {
  const s = Rules.shownStage;
  assert.equal(s(null, day(90)), 'Upcoming');
  assert.equal(s(null, day(30)), 'Contact Pending');
  assert.equal(s(null, day(0)), 'Contact Pending');
  assert.equal(s(null, day(-1)), 'Expired');
  assert.equal(s({ stage: 'Quote Shared' }, day(90)), 'Quote Shared');
  assert.equal(s({ stage: 'Quote Shared' }, day(-1)), 'Expired');
  assert.equal(s({ stage: 'Renewed' }, day(-1)), 'Renewed');
});

test('premium dates: only Life, by frequency, to the end of the premium term; month ends and leap years', () => {
  const d = (x: string) => new Date(`${x}T00:00:00Z`);
  const life = { type: 'Life' as const, status: 'Active' as const, startDate: d('2024-01-31'), endDate: d('2044-01-30'), premiumFrequency: 'Monthly' as const, premiumTermYears: 2, premiumEndDate: null };
  const dates = (p: object, a: string, b: string) => Rules.premiumDueDates({ ...life, ...p }, d(a), d(b)).map(iso);
  assert.deepEqual(dates({}, '2024-01-01', '2024-05-01'), ['2024-02-29', '2024-03-31', '2024-04-30']);
  assert.deepEqual(dates({}, '2025-12-01', '2026-06-01'), ['2025-12-31'], 'stops with the premium term');
  assert.deepEqual(dates({ premiumFrequency: 'Yearly', premiumTermYears: null }, '2026-01-01', '2028-01-01'), ['2026-01-31', '2027-01-31']);
  assert.deepEqual(dates({ premiumFrequency: 'Yearly', premiumTermYears: null, premiumEndDate: d('2027-01-31') }, '2026-01-01', '2029-01-01'), ['2026-01-31', '2027-01-31']);
  assert.deepEqual(dates({ premiumFrequency: 'Single' }, '2024-01-01', '2030-01-01'), []);
  assert.deepEqual(dates({ type: 'Health' }, '2024-01-01', '2030-01-01'), [], 'never assumed for other types');
  assert.deepEqual(dates({ status: 'Lapsed' }, '2024-01-01', '2030-01-01'), []);
});

test('working a renewal: stages, history, follow-up, outcome, reopening; the policy itself is never changed', async () => {
  await asOwner(async () => {
    const c = await newCustomer('Renewing');
    const p = await newPolicy(c._id);
    const id = p._id.toString();
    const end = iso(day(10));
    assert.equal((await Renewals.ofPolicy(id)).current!.stage, 'Contact Pending');
    await Renewals.setStage(id, { cycleEnd: end, stage: 'Quote Shared', renewalPremiumPaise: 3_300_000, remark: 'Sent', followUpDate: iso(day(2)) }, owner);
    let r = await Renewals.ofPolicy(id);
    assert.equal(r.current!.estimatedPremiumPaise, 3_300_000);
    assert.equal(r.current!.nextFollowUp!.type, 'Renewal');
    assert.equal((await Book.profile(c._id.toString())).metrics.nextRenewal!.policyId, id);
    const next = await newPolicy(c._id, { startDate: day(10), endDate: day(375) });
    assert.equal((await Renewals.ofPolicy(id)).candidates[0]._id, next._id.toString());
    await Renewals.setStage(id, { cycleEnd: end, stage: 'Renewed', renewedPolicyId: next._id.toString() }, owner);
    r = await Renewals.ofPolicy(id);
    assert.equal(r.current!.stage, 'Renewed');
    assert.equal(r.current!.renewedAs!._id, next._id.toString());
    assert.equal(r.history.length, 2);
    assert.equal((await Book.profile(c._id.toString())).metrics.nextRenewal!.policyId, next._id.toString(), 'a renewed cycle is not due any more');
    const inBook = (await Book.directory(q({ search: 'Renewing' }))).customers[0];
    assert.equal(inBook.dueSoon, 0);
    await Renewals.setStage(id, { cycleEnd: end, stage: 'Contact Pending' }, owner);
    r = await Renewals.ofPolicy(id);
    assert.equal(r.current!.renewedAs, null, 'reopened');
    const after = await models.tenantModels().Policy.findById(p._id).lean();
    assert.equal(after!.status, 'Active');
    assert.equal(iso(after!.endDate), end);
    assert.equal(after!.premiumPaise, 3_000_000);
    await assert.rejects(() => Renewals.setStage(id, { cycleEnd: end, stage: 'Contacted', followUpDate: iso(day(-3)) }, owner), code('FOLLOW_UP_IN_PAST'));
    const stranger = await newPolicy((await newCustomer('Stranger'))._id);
    await assert.rejects(() => Renewals.setStage(id, { cycleEnd: end, stage: 'Renewed', renewedPolicyId: stranger._id.toString() }, owner), code('POLICY_NOT_FOUND'));
    await assert.rejects(() => Renewals.setStage(id, { cycleEnd: iso(day(50)), stage: 'Contacted' }, owner), code('RENEWAL_CYCLE_CHANGED'));
    const draft = await newPolicy(c._id, { status: 'Draft' });
    await assert.rejects(() => Renewals.setStage(draft._id.toString(), { cycleEnd: end, stage: 'Contacted' }, owner), code('NOT_RENEWABLE'));
  });
});

test('a policy renewed in place (dates moved on) keeps the outcome of the earlier cycle in the calendar', async () => {
  await asOwner(async () => {
    const p = await newPolicy((await newCustomer('In place'))._id);
    await Renewals.setStage(p._id.toString(), { cycleEnd: iso(day(10)), stage: 'Renewed', renewalPremiumPaise: 3_200_000 }, owner);
    await Policies.update(p._id.toString(), { startDate: iso(day(11)), endDate: iso(day(376)), premiumPaise: 3_200_000 } as never, owner);
    const year = (await Renewals.list(rq({ search: p.policyNumber }))).rows;
    assert.ok(year.some((r) => iso(r.date) === iso(day(10)) && r.stage === 'Renewed' && r.estimatedPremiumPaise === 3_200_000));
    const next = (await Renewals.list(rq({ search: p.policyNumber, fy: fyOf(day(376)) }))).rows.find((r) => iso(r.date) === iso(day(376)));
    assert.equal(next!.stage, 'Upcoming');
    const changes = (await models.tenantModels().Policy.findById(p._id).lean())!.history.at(-1)!.changes!;
    assert.deepEqual(changes.find((c) => c.field === 'premium'), { field: 'premium', from: '₹30,000', to: '₹32,000' });
    assert.ok(changes.some((c) => c.field === 'endDate' && c.to === iso(day(376))));
    assert.ok(!changes.some((c) => c.field === 'sumInsured'), 'only what changed');
  });
});

test('calendar: figures, months, filters, paging and export agree; an agent gets only their own; maturities are not renewals', async () => {
  await asB(async () => undefined);
  const fy = '2030-31';
  const at = (d: string) => new Date(`${d}T00:00:00Z`);
  await asOwner(async () => {
    const c = await newCustomer('Calendar');
    const term = (end: string, extra: object = {}) => newPolicy(c._id, { startDate: new Date(at(end).getTime() - 364 * 86_400_000), endDate: at(end), ...extra });
    const first = await term('2030-04-01', { agentId: AG1 });
    await term('2030-04-30', { insurer: 'Niva Bupa', premiumPaise: 1_000_000 });
    await term('2031-03-31', { agentId: AG2 });
    await term('2031-04-01');
    await term('2030-06-15', { status: 'Cancelled' });
    await newPolicy(c._id, { type: 'Life', startDate: at('2010-08-10'), endDate: at('2030-08-10'), premiumPaise: 500_000 });
    await newPolicy(c._id, { type: 'Life', startDate: at('2020-05-05'), endDate: at('2045-05-05'), premiumPaise: 700_000 });
    await Renewals.setStage(first._id.toString(), { cycleEnd: '2030-04-01', stage: 'Lost', lostReason: 'Price' }, owner);

    const o = await Renewals.overview(rq({ fy }));
    assert.equal(o.summary.total, 3, '1 April and 31 March are in, the next 1 April is out');
    assert.equal(o.summary.lost, 1);
    assert.equal(o.summary.estimatedPremiumPaise, 4_000_000, 'lost renewals are not counted');
    assert.equal(o.summary.maturities, 1);
    assert.equal(o.summary.premiumDues, 1);
    assert.equal(o.months.length, 12);
    assert.deepEqual([o.months[0].month, o.months[0].renewals, o.months[11].month, o.months[11].renewals], ['2030-04', 2, '2031-03', 1]);
    assert.equal(o.months.reduce((s, m) => s + m.renewals, 0), o.summary.total);
    assert.equal((await Renewals.list(rq({ fy }))).total, 3);
    assert.equal((await Renewals.list(rq({ fy, month: '2030-04' }))).total, 2);
    assert.equal((await Renewals.list(rq({ fy, day: '2030-04-30' }))).total, 1);
    assert.equal((await Renewals.list(rq({ fy, stage: 'Open' }))).total, 2);
    assert.equal((await Renewals.list(rq({ fy, insurer: 'Niva Bupa' }))).total, 1);
    assert.equal((await Renewals.list(rq({ fy, agentId: 'none' }))).total, 1);
    assert.equal((await Renewals.list(rq({ fy, kind: 'all' }))).total, 5);
    const page2 = await Renewals.list(rq({ fy, page: 2, limit: 2 }));
    assert.deepEqual([page2.rows.length, page2.totalPages], [1, 2]);
    const month = await Renewals.month(rq({ fy, month: '2030-04', kind: 'all' }));
    assert.deepEqual(Object.keys(month.days), ['2030-04-01', '2030-04-30']);
    assert.equal((await Renewals.exportRows(rq({ fy }))).rows.length, 4);
  });
  await asAgent(AG1, async () => {
    assert.equal((await Renewals.overview(rq({ fy }))).summary.total, 1);
    assert.equal((await Renewals.overview(rq({ fy }))).filters.agents.length, 1);
    assert.equal((await Renewals.exportRows(rq({ fy }))).rows.length, 2);
  });
});

// ---------- follow-ups about a customer ----------

const fq = (extra: Record<string, unknown> = {}) => ({ page: 1, limit: 50, view: 'open', sortDir: 'asc', ...extra }) as never;

test('a follow-up about a customer: listed, searched, rescheduled, merged; agents see only theirs; another company none', async () => {
  const x = await asOwner(async () => {
    const [lead, kept] = [await newCustomer('Lead Person'), await newCustomer('Kept Person')];
    const mine = await newCustomer('Agent Lead', { ownerAgentId: AG1 });
    const f = await FollowUps.create({ customerId: lead._id.toString(), date: iso(day(2)), time: '10:00' } as never, owner);
    const g = await FollowUps.create({ customerId: mine._id.toString(), date: iso(day(2)), time: '10:00' } as never, owner);
    assert.equal(f.customer!.name, 'Lead Person');
    assert.equal((await FollowUps.list(fq({ search: 'Lead Person' }))).total, 1);
    const moved = await FollowUps.reschedule(f._id.toString(), { date: iso(day(4)), time: '11:00' }, owner);
    assert.equal(moved.customerId!.toString(), lead._id.toString());
    assert.ok((await Timeline.timeline(lead._id.toString(), tl({ kinds: ['followup'] }))).total >= 2);
    assert.ok((await Book.profile(lead._id.toString())).followUps.some((z) => z._id === moved._id.toString() && z.policyId === null));
    await Customers.merge(lead._id.toString(), kept._id.toString(), owner);
    assert.equal((await FollowUps.list(fq({ customerId: kept._id.toString() }))).total, 1);
    return { f: moved._id.toString(), g: g._id.toString(), kept: kept._id.toString(), mine: mine._id.toString() };
  });
  await asAgent(AG1, async () => {
    const ids = (await FollowUps.list(fq())).followUps.map((z) => z._id.toString());
    assert.ok(ids.includes(x.g) && !ids.includes(x.f));
    await assert.rejects(() => FollowUps.complete(x.f, {}, AG1), status(404));
    await assert.rejects(() => FollowUps.create({ customerId: x.kept, date: iso(day(2)), time: '10:00' } as never, AG1), status(404));
  });
  await asAgent(AG2, async () => assert.ok(!(await FollowUps.list(fq())).followUps.some((z) => z._id.toString() === x.g)));
  await asB(async () => {
    await assert.rejects(() => FollowUps.complete(x.f, {}, ownerB), status(404));
    await assert.rejects(() => FollowUps.create({ customerId: x.kept, date: iso(day(2)), time: '10:00' } as never, ownerB), status(404));
  });
});

// ---------- receipts ----------

const receipt = (extra: Record<string, unknown> = {}) => ({ dueDate: iso(day(-355)), amountPaise: 3_000_000, paidOn: iso(today()), mode: 'UPI', requestId: crypto.randomUUID(), ...extra }) as never;

test('receipts: nothing is owed until tracking starts; partial, full, double click, void and reinstated balance', async () => {
  await asOwner(async () => {
    const c = await newCustomer('Payer');
    const p = await newPolicy(c._id);
    const id = p._id.toString();
    let l = await Receipts.ofPolicy(id);
    assert.deepEqual([l.tracked, l.outstandingPaise, l.dues[0].status], [false, 0, 'Not recorded'], 'old unrecorded payments are not debts');
    const first = receipt({ amountPaise: 1_000_000 });
    await Promise.all([Receipts.record(id, first, owner), Receipts.record(id, first, owner)]);
    l = await Receipts.record(id, first, owner);
    assert.deepEqual([l.receipts.length, l.outstandingPaise, l.dues[0].status], [1, 2_000_000, 'Part paid']);
    l = await Receipts.record(id, receipt({ amountPaise: 2_000_000 }), owner);
    assert.deepEqual([l.outstandingPaise, l.dues[0].status], [0, 'Paid']);
    assert.equal((await Book.profile(c._id.toString())).metrics.premium.receivedPaise, 3_000_000);
    await assert.rejects(() => Receipts.voidReceipt(id, l.receipts[0]._id, 'Cheque bounced', staffActor), code('RECEIPT_NOT_YOURS'));
    const gone = l.receipts.find((r) => r.amountPaise === 2_000_000)!._id;
    l = await Receipts.voidReceipt(id, gone, 'Cheque bounced', ownerActor);
    assert.deepEqual([l.receipts.length, l.outstandingPaise], [2, 2_000_000], 'kept in the history, not counted');
    await assert.rejects(() => Receipts.voidReceipt(id, gone, 'Again', ownerActor), code('RECEIPT_VOIDED'));
    await assert.rejects(() => Receipts.record(id, receipt({ dueDate: iso(day(-100)) }), owner), code('NOT_A_DUE_DATE'));
    await assert.rejects(() => Receipts.record(id, receipt({ paidOn: iso(day(5)) }), owner), code('PAID_IN_FUTURE'));
    await asB(async () => {
      await assert.rejects(() => Receipts.ofPolicy(id), status(404));
      await assert.rejects(() => Receipts.record(id, receipt(), ownerB), status(404));
      await assert.rejects(() => Receipts.ofCustomer(c._id.toString()), status(404));
    });
    await asAgent(AG1, async () => assert.rejects(() => Receipts.ofPolicy(id), status(404)));
  });
});

test('instalments: only when the user says so; the split adds up to the total; the calendar shows amount and payment', async () => {
  await asOwner(async () => {
    const p = await newPolicy((await newCustomer('Instalments'))._id, { premiumFrequency: 'Quarterly', premiumPaise: 1_000_001, startDate: day(-100), endDate: day(264) });
    const id = p._id.toString();
    assert.equal((await Receipts.ofPolicy(id)).dues.length, 1);
    await Policies.update(id, { payInInstalments: true } as never, owner);
    const l = await Receipts.ofPolicy(id);
    assert.equal(l.dues.length, 4);
    assert.equal(l.dues.reduce((n, d) => n + d.amountPaise, 0), 1_000_001);
    const next = l.dues.find((d) => d.date > today())!;
    await Receipts.record(id, receipt({ dueDate: iso(next.date), amountPaise: next.amountPaise }), owner);
    const row = (await Renewals.list(rq({ kind: 'premium', fy: fyOf(next.date), search: p.policyNumber }))).rows.find((r) => iso(r.date) === iso(next.date))!;
    assert.deepEqual([row.premiumPaise, row.payment], [250_000, 'Paid']);
    assert.ok((await Renewals.overview(rq({ fy: fyOf(today()), search: p.policyNumber }))).summary.receivedPremiumPaise >= 250_000);
  });
});

test('annual premium: a quarterly life premium counts four times, a single one not at all, other types as stored', () => {
  const life = { type: 'Life' as const, startDate: day(-400), endDate: day(6000), premiumPaise: 100 };
  assert.equal(Rules.annualPremiumPaise({ ...life, premiumFrequency: 'Quarterly' }), 400);
  assert.equal(Rules.annualPremiumPaise({ ...life, premiumFrequency: 'Single' }), 0);
  assert.equal(Rules.annualPremiumPaise({ ...life, type: 'Health', premiumFrequency: 'Monthly' }), 100);
});

// ---------- many at once, reminders ----------

test('bulk: each item has its own result; one refused item does not stop the others', async () => {
  await asOwner(async () => {
    const c = await newCustomer('Bulk');
    const [a, b, draft] = [await newPolicy(c._id), await newPolicy(c._id), await newPolicy(c._id, { status: 'Draft' })];
    const item = (p: { _id: Types.ObjectId }) => ({ policyId: p._id.toString(), cycleEnd: iso(day(10)) });
    const r = await Bulk.setStage({ items: [item(a), item(draft), { policyId: new Types.ObjectId().toString(), cycleEnd: iso(day(10)) }, item(b)], stage: 'Contacted' }, owner);
    assert.deepEqual(r.results.map((x) => x.ok), [true, false, false, true]);
    assert.equal((await Renewals.ofPolicy(b._id.toString())).current!.stage, 'Contacted');
    const g = await Bulk.assignAgent([a._id.toString(), b._id.toString()], AG1.toString(), owner);
    assert.equal(g.done, 2);
    await asB(async () => assert.equal((await Bulk.setStage({ items: [item(a)], stage: 'Lost' }, ownerB)).done, 0));
    await asAgent(AG2, async () => assert.equal((await Bulk.setStage({ items: [item(a)], stage: 'Lost' }, AG2)).done, 0));
    await asAgent(AG1, async () => assert.equal((await Bulk.assignAgent([a._id.toString()], AG2.toString(), AG1)).done, 0, 'agents never reassign'));
  });
});

test('reminders: one email a day per renewal, without policy number or amount; noted on the timeline; closed or unreachable refused', async () => {
  await asOwner(async () => {
    const c = await newCustomer('Remind Me', { email: 'remind@c360.test' });
    const p = await newPolicy(c._id);
    const item = { policyId: p._id.toString(), cycleEnd: iso(day(10)) };
    const send = (channel: 'email' | 'whatsapp' = 'email', i = item) => Bulk.remind({ items: [i], channel, language: 'en' }, owner);
    const before = Email.outbox.messages.length;
    const both = await Promise.all([send(), send()]);
    assert.equal(both.reduce((n, r) => n + r.done, 0), 1, 'asked twice at once: sent once');
    const jobs = await mongoose.connection.collection('emailjobs').find({ to: 'remind@c360.test' }).toArray();
    assert.equal(jobs.length, 1);
    const { renderEmail } = await import('../../src/modules/platform/email/email.registry.js');
    for (const language of ['en', 'hi', 'gu']) {
      const mail = renderEmail('renewal_reminder', { language, name: 'Remind Me', agencyName: 'A', insuranceType: 'Health', dueOn: '1 Jan 2027' });
      assert.ok(mail.text.includes('1 Jan 2027'));
    }
    assert.ok(!JSON.stringify(Email.outbox.messages.slice(before)).includes(p.policyNumber));
    assert.equal((await Timeline.timeline(c._id.toString(), tl({ noteType: 'Email' }))).total, 1);
    assert.equal((await send('whatsapp')).done, 1);
    const silent = await newPolicy((await newCustomer('No Email'))._id);
    assert.match((await send('email', { policyId: silent._id.toString(), cycleEnd: iso(day(10)) })).results[0].message!, /no email/);
    await Renewals.setStage(item.policyId, { cycleEnd: item.cycleEnd, stage: 'Renewed' }, owner);
    assert.match((await send()).results[0].message!, /already renewed/);
    await asB(async () => assert.equal((await Bulk.remind({ items: [item], channel: 'email', language: 'en' }, ownerB)).done, 0));
  });
});

test('paging in the database and in memory give the same customers; every group is offered', async () => {
  await asOwner(async () => {
    const all = await Book.directory(q({ limit: 100, sort: 'newest' }));
    const seen: string[] = [];
    for (let page = 1; page <= all.totalPages + Math.ceil(all.total / 7); page++) seen.push(...(await Book.directory(q({ page, limit: 7, sort: 'newest' }))).customers.map((c) => c._id));
    assert.equal(new Set(seen).size, all.total);
    const memory = await Book.directory(q({ limit: 100, sort: 'policies' }));
    const figures = (r: typeof all) => Object.fromEntries(r.customers.map((c) => [c._id, [c.policies, c.premiumPaise, c.dueSoon, c.sameName]]));
    assert.deepEqual(figures(all), figures(memory));
    assert.equal((await Groups.options()).length, await models.tenantModels().FamilyGroup.countDocuments({}));
  });
});

test('searching a customer id or group code never matches its digits inside a mobile number', async () => {
  await asOwner(async () => {
    const wanted = await newCustomer('Wanted');
    const other = await newCustomer('Bystander', { phone: `98${wanted.code!.slice(4)}7777` });
    await newPolicy(wanted._id);
    await newPolicy(other._id);
    assert.deepEqual((await Book.directory(q({ search: wanted.code }))).customers.map((c) => c.name), ['Wanted']);
    assert.deepEqual((await Renewals.list(rq({ search: wanted.code }))).rows.map((r) => r.customer!.name), ['Wanted']);
    assert.equal((await Book.directory(q({ search: other.phone }))).total, 1, 'a mobile still finds its customer');
    assert.equal((await Renewals.list(rq({ search: other.phone.slice(0, 6) }))).rows.filter((r) => r.customer!.name === 'Bystander').length, 1);
  });
});

test('a draft policy deleted with notes: the notes stay with the customer', async () => {
  await asOwner(async () => {
    const c = await newCustomer('Draft notes');
    const p = await newPolicy(c._id, { status: 'Draft' });
    await Notes.create(c._id.toString(), { type: 'General', content: 'keep me', policyId: p._id.toString() }, ownerActor);
    await Policies.remove(p._id.toString());
    assert.equal((await Timeline.timeline(c._id.toString(), tl({ search: 'keep me' }))).total, 1);
  });
});
