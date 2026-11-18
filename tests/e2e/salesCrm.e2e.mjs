/**
 * End-to-end HTTP test of Staff Management and the CRM (npm run test:crm, part of test:e2e).
 *
 * Own in-memory MongoDB replica set, seeded with the demo data, the real server on port 5063.
 * Checks: staff creation and first-sign-in password change, that staff reach ONLY the CRM routes
 * (every Super Admin route answers 403), that staff see only their assigned clients (404 for any
 * other), notes and follow-ups (order, complete with outcome, cancel, reschedule, double completion),
 * reassignment moving pending follow-ups, client activity tracking (login, activity, throttle),
 * the client-list filters and sorts, deactivation, the sales overview, and that existing Super
 * Admin endpoints still answer as before.
 *
 * NODE_ENV=test: config/env.ts does not load .env, so no real database or Atlas can be touched.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5063;
const base = `http://localhost:${PORT}/api`;

try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it and retry.`);
  process.exit(1);
} catch {
  // nothing listening: good
}

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('insuraa_platform_crm_test');
const env = { ...process.env, PLATFORM_MONGODB_URI: uri, PORT: String(PORT), NODE_ENV: 'test', APP_ENV: 'test', JWT_EXPIRES_IN: '15m', RUN_JOBS: 'false', PINCODE_PROVIDER: 'disabled', AUTH_RATE_LIMIT_MAX_REQUESTS: '1000' };

await new Promise((resolve, reject) => {
  const seed = spawn('npx', ['tsx', 'src/scripts/seed.ts'], { cwd: backend, env, shell: true, stdio: 'inherit' });
  seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited with ${code}`))));
});

const server = spawn('npx', ['tsx', 'src/server.ts'], { cwd: backend, env, shell: true });
server.stdout.on('data', () => {});
server.stderr.on('data', (d) => process.stderr.write(d));
for (let i = 0; i < 60; i++) {
  try { await fetch(`${base}/health`); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
}

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`);
  if (!cond) failures++;
};
const tidOf = (token) => {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid; } catch { return undefined; }
};
const call = async (method, p, { token, body, cookie } = {}) => {
  const tid = token ? tidOf(token) : undefined;
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(tid ? { 'X-Tenant-Id': tid } : {}),
      ...(cookie ? { Cookie: cookie, 'X-CSRF-Protection': '1' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  const setCookie = res.headers.getSetCookie?.() ?? [];
  return { status: res.status, json, cookie: setCookie.map((c) => c.split(';')[0]).join('; ') };
};
const platformLogin = (email, password = 'password123') => call('POST', '/v1/platform/auth/login', { body: { email, password } });
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const db = new MongoClient(uri);
await db.connect();
const tenants = db.db().collection('tenants');
const notes = db.db().collection('clientnotes');

try {
  const sa = (await platformLogin('superadmin@insuraa.com')).json.data.tokens.accessToken;
  const one = await tenants.findOne({ name: 'Client One Insurance' });
  const two = await tenants.findOne({ name: 'Client Two Brokers' });
  const ONE = one._id.toString();
  const TWO = two._id.toString();

  // ---------- existing Super Admin endpoints still answer ----------
  const dash = await call('GET', '/v1/platform/dashboard', { token: sa });
  check('super admin dashboard still works (staff not counted as users)', dash.status === 200 && dash.json.data.totalUsers === 3, JSON.stringify(dash.json.data?.totalUsers));
  const plain = await call('GET', '/v1/platform/tenants', { token: sa });
  check('client list: default (newest first) with lifecycle and owner', plain.status === 200 && plain.json.data.length === 2 && plain.json.data[0].name === 'Client Two Brokers' && !!plain.json.data[0].lifecycleState && typeof plain.json.data[0].ownerUserId === 'object');
  const paid = await call('GET', '/v1/platform/tenants?state=ACTIVE_PAID', { token: sa });
  check('client list: state filter still works', paid.json.data?.length === 1 && paid.json.data[0]._id === ONE);
  check('seeded sales executive is assigned Client One', paid.json.data[0].assignedStaff?.name === 'Neha Sharma');

  // ---------- staff accounts ----------
  const created = await call('POST', '/v1/platform/staff', { token: sa, body: { name: 'Arjun Mehta', email: 'arjun@insuraa.com', phone: '+91 9800000001', password: 'TempPass123' } });
  check('super admin adds a sales executive', created.status === 201 && created.json.data.role === 'sales_executive' && created.json.data.mustChangePassword === true, JSON.stringify(created.json));
  const A_ID = created.json.data.id;
  const createdB = await call('POST', '/v1/platform/staff', { token: sa, body: { name: 'Bina Rao', email: 'bina@insuraa.com', password: 'TempPass456' } });
  const B_ID = createdB.json.data.id;
  const dupStaff = await call('POST', '/v1/platform/staff', { token: sa, body: { name: 'Again', email: 'ARJUN@insuraa.com', password: 'TempPass123' } });
  check('same email twice → 409 EMAIL_IN_USE', dupStaff.status === 409 && dupStaff.json.code === 'EMAIL_IN_USE');
  const clientEmail = await call('POST', '/v1/platform/staff', { token: sa, body: { name: 'Owner', email: 'owner1@insuraa.com', password: 'TempPass123' } });
  check('a client user email cannot become staff → 409', clientEmail.status === 409);
  const list = await call('GET', '/v1/platform/staff', { token: sa });
  check('staff list shows the 3 staff with workload', list.status === 200 && list.json.data.length === 3 && list.json.data.every((s) => s.workload && typeof s.workload.assignedClients === 'number'));

  // ---------- first sign-in ----------
  const aLogin = await platformLogin('arjun@insuraa.com', 'TempPass123');
  check('staff signs in to the Super Admin panel', aLogin.status === 200 && aLogin.json.data.user.platformRole === 'sales_executive' && aLogin.json.data.user.mustChangePassword === true);
  const blockedUntilChange = await call('GET', '/v1/platform/crm/clients', { token: aLogin.json.data.tokens.accessToken });
  check('until the temporary password is changed → 403 PASSWORD_CHANGE_REQUIRED', blockedUntilChange.status === 403 && blockedUntilChange.json.code === 'PASSWORD_CHANGE_REQUIRED');
  const changed = await call('POST', '/v1/platform/auth/change-password', { token: aLogin.json.data.tokens.accessToken, body: { currentPassword: 'TempPass123', newPassword: 'ArjunOwn#2026' } });
  check('staff changes the password', changed.status === 200, JSON.stringify(changed.json));
  const A = changed.json.data.tokens.accessToken;
  const me = await call('GET', '/v1/platform/auth/me', { token: A });
  check('/me works for staff', me.status === 200 && me.json.data.user.platformRole === 'sales_executive' && me.json.data.mustChangePassword === false);
  const refreshed = await call('POST', '/v1/platform/auth/refresh', { cookie: aLogin.cookie });
  check('staff session refresh through the cookie', refreshed.status === 200 && !!refreshed.json.data.tokens.accessToken, JSON.stringify(refreshed.json));
  const bLogin = await platformLogin('bina@insuraa.com', 'TempPass456');
  const B = (await call('POST', '/v1/platform/auth/change-password', { token: bLogin.json.data.tokens.accessToken, body: { currentPassword: 'TempPass456', newPassword: 'BinaOwn#2026' } })).json.data.tokens.accessToken;

  // ---------- staff can't reach Super Admin routes ----------
  const forbidden = [
    ['GET', '/v1/platform/dashboard'],
    ['GET', '/v1/platform/tenants'],
    ['GET', `/v1/platform/tenants/${ONE}`],
    ['PATCH', `/v1/platform/tenants/${ONE}/status`, { status: 'suspended' }],
    ['POST', `/v1/platform/tenants/${ONE}/assign-plan`, { planId: ONE }],
    ['POST', `/v1/platform/tenants/${ONE}/deletion`, { confirmName: 'x' }],
    ['GET', '/v1/platform/staff'],
    ['POST', '/v1/platform/staff', { name: 'X', email: 'x@insuraa.com', password: 'TempPass123' }],
    ['POST', '/v1/platform/staff/assignments', { tenantIds: [TWO], staffId: A_ID }],
    ['GET', '/v1/platform/sales-overview'],
    ['GET', '/v1/platform/users'],
    ['GET', '/v1/platform/plans'],
    ['GET', '/v1/platform/system'],
  ];
  let allForbidden = true;
  for (const [m, p, body] of forbidden) {
    const r = await call(m, p, { token: A, body });
    if (r.status !== 403 || r.json.code !== 'SUPER_ADMIN_REQUIRED') { allForbidden = false; console.log(`   ${m} ${p} → ${r.status} ${r.json.code}`); }
  }
  check(`staff get 403 SUPER_ADMIN_REQUIRED on all ${forbidden.length} Super Admin routes tried`, allForbidden);
  const tenantLoginAsStaff = await call('POST', '/v1/auth/login', { body: { email: 'arjun@insuraa.com', password: 'ArjunOwn#2026' } });
  check('staff cannot sign in to the client app → 403 USE_ADMIN_PANEL', tenantLoginAsStaff.status === 403 && tenantLoginAsStaff.json.code === 'USE_ADMIN_PANEL');
  const owner1 = await call('POST', '/v1/auth/login', { body: { email: 'owner1@insuraa.com', password: 'password123' } });
  const O1 = owner1.json.data.tokens.accessToken;
  const tenantTokenOnCrm = await call('GET', '/v1/platform/crm/clients', { token: O1 });
  check('a client (tenant) token cannot use the CRM → 403 WRONG_TOKEN_SCOPE', tenantTokenOnCrm.status === 403 && tenantTokenOnCrm.json.code === 'WRONG_TOKEN_SCOPE');

  // ---------- assignment and staff scoping ----------
  const assign = await call('POST', '/v1/platform/staff/assignments', { token: sa, body: { tenantIds: [ONE], staffId: A_ID } });
  check('super admin assigns Client One to Arjun', assign.status === 200 && assign.json.data.updated === 1, JSON.stringify(assign.json));
  const aClients = await call('GET', `/v1/platform/crm/clients?staffId=${B_ID}`, { token: A });
  check('staff list = only their assigned client (staffId in the query is ignored)', aClients.json.data?.length === 1 && aClients.json.data[0].id === ONE, JSON.stringify(aClients.json.data?.map((c) => c.name)));
  check('staff client row has subscription + activity, never infrastructure', aClients.json.data[0].plan?.name === 'Gold' && 'activity' in aClients.json.data[0] && !('infra' in aClients.json.data[0]));
  const aDetail = await call('GET', `/v1/platform/crm/clients/${ONE}`, { token: A });
  check('staff opens their client: company, users with sign-in times', aDetail.status === 200 && Array.isArray(aDetail.json.data.users) && aDetail.json.data.users.length >= 1 && !('infra' in aDetail.json.data));
  const notMine = [
    await call('GET', `/v1/platform/crm/clients/${TWO}`, { token: A }),
    await call('GET', `/v1/platform/crm/clients/${TWO}/notes`, { token: A }),
    await call('POST', `/v1/platform/crm/clients/${TWO}/notes`, { token: A, body: { body: 'sneaky', interactionType: 'CALL' } }),
    await call('GET', `/v1/platform/crm/follow-ups?tenantId=${TWO}`, { token: A }),
  ];
  check('an unassigned client is 404 for staff (detail, notes, add note, follow-ups)', notMine.every((r) => r.status === 404), notMine.map((r) => r.status).join(','));
  check('nothing was written for the client staff may not see', (await notes.countDocuments({ tenantId: two._id })) === 0);

  // ---------- notes ----------
  const pastFollowUp = await call('POST', `/v1/platform/crm/clients/${ONE}/notes`, { token: A, body: { body: 'x', interactionType: 'CALL', followUp: { dueAt: inHours(-3) } } });
  check('a follow-up in the past → 400 FOLLOW_UP_IN_PAST', pastFollowUp.status === 400 && pastFollowUp.json.code === 'FOLLOW_UP_IN_PAST');
  const futureInteraction = await call('POST', `/v1/platform/crm/clients/${ONE}/notes`, { token: A, body: { body: 'x', interactionType: 'CALL', interactedAt: inHours(5) } });
  check('an interaction in the future → 400', futureInteraction.status === 400);
  const badType = await call('POST', `/v1/platform/crm/clients/${ONE}/notes`, { token: A, body: { body: 'x', interactionType: 'SMOKE_SIGNAL' } });
  check('unknown interaction type → 400', badType.status === 400);
  const older = await call('POST', `/v1/platform/crm/clients/${ONE}/notes`, { token: A, body: { body: 'Client did not answer the call.', interactionType: 'CALL', interactedAt: inHours(-26) } });
  const n1 = await call('POST', `/v1/platform/crm/clients/${ONE}/notes`, {
    token: A,
    body: { body: 'Discussed subscription renewal on WhatsApp.', interactionType: 'WHATSAPP', followUp: { dueAt: inHours(48), reason: 'Send the renewal quote' } },
  });
  check('staff adds a note with a follow-up', n1.status === 201 && n1.json.data.followUp.status === 'PENDING' && n1.json.data.author.name === 'Arjun Mehta' && n1.json.data.followUp.assignee?.id === A_ID, JSON.stringify(n1.json));
  const saNote = await call('POST', `/v1/platform/crm/clients/${ONE}/notes`, { token: sa, body: { body: 'Explained the policy upload module.', interactionType: 'MEETING', interactedAt: inHours(-2) } });
  check('super admin adds a note to the same client', saNote.status === 201 && saNote.json.data.author.name === 'Super Admin');
  const timeline = await call('GET', `/v1/platform/crm/clients/${ONE}/notes`, { token: A });
  const order = timeline.json.data?.map((n) => n.id);
  check('timeline newest interaction first, with author of each', timeline.json.meta.total === 3 && order[0] === n1.json.data.id && order[1] === saNote.json.data.id && order[2] === older.json.data.id, JSON.stringify(order));
  const oneAfterNotes = await tenants.findOne({ _id: one._id });
  check('client summaries: last interaction and next follow-up', Math.abs(new Date(oneAfterNotes.crm.lastInteractionAt) - new Date(n1.json.data.interactedAt)) < 1000 && new Date(oneAfterNotes.crm.nextFollowUpAt).toISOString() === new Date(n1.json.data.followUp.dueAt).toISOString());

  // ---------- follow-ups ----------
  const bAttempt = await call('POST', `/v1/platform/crm/follow-ups/${n1.json.data.id}/complete`, { token: B, body: {} });
  check("another staff member cannot complete someone else's client follow-up → 404", bAttempt.status === 404);
  const bLists = await call('GET', '/v1/platform/crm/follow-ups?view=pending', { token: B });
  check('a staff member with no clients sees no follow-ups', bLists.status === 200 && bLists.json.data.length === 0);
  // An overdue one, made overdue directly in the database (time cannot be moved over HTTP).
  const n2 = await call('POST', `/v1/platform/crm/clients/${ONE}/notes`, { token: A, body: { body: 'Client facing a technical issue with PDFs.', interactionType: 'CALL', followUp: { dueAt: inHours(1) } } });
  const pastDue = new Date(Date.now() - 2 * 3600_000);
  await notes.updateOne({ _id: new ObjectId(n2.json.data.id) }, { $set: { 'followUp.dueAt': pastDue } });
  await tenants.updateOne({ _id: one._id }, { $set: { 'crm.nextFollowUpAt': pastDue } });
  const overdue = await call('GET', '/v1/platform/crm/follow-ups?view=overdue', { token: A });
  check('overdue view lists it, with client name and tab counts', overdue.json.data?.length === 1 && overdue.json.data[0].client.name === 'Client One Insurance' && overdue.json.data[0].followUp.overdue === true && overdue.json.meta.counts.overdue === 1, JSON.stringify(overdue.json.meta));
  const counts = await call('GET', '/v1/platform/crm/follow-ups/counts', { token: A });
  check('counts endpoint: one call for every board column', counts.status === 200 && counts.json.data.overdue === 1 && typeof counts.json.data.upcoming === 'number' && typeof counts.json.data.completed === 'number', JSON.stringify(counts.json.data));
  const page1 = await call('GET', '/v1/platform/crm/follow-ups?view=pending&limit=1&includeCounts=0', { token: A });
  const page2 = await call('GET', '/v1/platform/crm/follow-ups?view=pending&limit=1&page=2&includeCounts=0', { token: A });
  check('scroll paging: hasMore without counts, next page continues', page1.json.data?.length === 1 && page1.json.meta.hasMore === true && !('counts' in page1.json.meta) && page2.json.data?.length === 1 && page2.json.data[0].id !== page1.json.data[0].id && page2.json.meta.hasMore === false, JSON.stringify([page1.json.meta, page2.json.meta]));
  const bCounts = await call('GET', '/v1/platform/crm/follow-ups/counts', { token: B });
  check("counts are scoped: another staff member's counts are 0", bCounts.json.data?.overdue === 0 && bCounts.json.data?.upcoming === 0);
  const overdueClients = await call('GET', '/v1/platform/tenants?followUp=overdue', { token: sa });
  check('client list filter: follow-up overdue', overdueClients.json.data?.length === 1 && overdueClients.json.data[0]._id === ONE);
  const aDash = await call('GET', '/v1/platform/crm/dashboard', { token: A });
  check('staff dashboard: 1 assigned client, 1 overdue follow-up, recently contacted', aDash.status === 200 && aDash.json.data.clients.total === 1 && aDash.json.data.followUps.overdue === 1 && aDash.json.data.recentlyContacted[0]?.id === ONE, JSON.stringify(aDash.json.data?.followUps));

  const done = await call('POST', `/v1/platform/crm/follow-ups/${n2.json.data.id}/complete`, {
    token: A,
    body: { outcome: { body: 'Fixed: explained how to re-upload. Client happy.', interactionType: 'CALL', followUp: { dueAt: inHours(72), reason: 'Check the next upload' } } },
  });
  check('complete a follow-up with an outcome note that schedules the next one', done.status === 200 && done.json.data.outcome?.followUp?.status === 'PENDING', JSON.stringify(done.json));
  const again = await call('POST', `/v1/platform/crm/follow-ups/${n2.json.data.id}/complete`, { token: A, body: {} });
  check('completing it twice → 409 FOLLOW_UP_NOT_PENDING', again.status === 409 && again.json.code === 'FOLLOW_UP_NOT_PENDING');
  const n2Doc = await notes.findOne({ _id: new ObjectId(n2.json.data.id) });
  check('completed follow-up keeps who closed it and links the outcome note', n2Doc.followUp.status === 'COMPLETED' && n2Doc.followUp.closedBy.toString() === A_ID && n2Doc.followUp.outcomeNoteId.toString() === done.json.data.outcome.id);
  const oneNow = await tenants.findOne({ _id: one._id });
  check('next follow-up recomputed (the 48h one is now the earliest)', new Date(oneNow.crm.nextFollowUpAt).toISOString() === new Date(n1.json.data.followUp.dueAt).toISOString());
  const resched = await call('PATCH', `/v1/platform/crm/follow-ups/${n1.json.data.id}`, { token: A, body: { dueAt: inHours(96) } });
  check('reschedule a pending follow-up', resched.status === 200 && new Date(resched.json.data.followUp.dueAt) > new Date(Date.now() + 95 * 3600_000));
  const cancel = await call('POST', `/v1/platform/crm/follow-ups/${n1.json.data.id}/cancel`, { token: A, body: { reason: 'Client already renewed' } });
  check('cancel a follow-up', cancel.status === 200 && cancel.json.data.followUp.status === 'CANCELLED');
  const completedView = await call('GET', '/v1/platform/crm/follow-ups?view=completed', { token: A });
  check('completed view', completedView.json.data?.length === 1 && completedView.json.data[0].followUp.closedBy?.name === 'Arjun Mehta');
  const sortedNext = await call('GET', '/v1/platform/tenants?sort=next_follow_up', { token: sa });
  check('sort by upcoming follow-up: clients with one first', sortedNext.json.data?.[0]?._id === ONE);
  const editAttempt = await call('PATCH', `/v1/platform/crm/clients/${ONE}/notes`, { token: A, body: { body: 'rewrite history' } });
  check('notes cannot be edited (no such route: refused)', editAttempt.status === 404 || editAttempt.status === 403, String(editAttempt.status));

  // ---------- reassignment ----------
  const reassign = await call('POST', '/v1/platform/staff/assignments', { token: sa, body: { tenantIds: [ONE], staffId: B_ID } });
  check('reassign Client One to Bina', reassign.status === 200 && reassign.json.data.updated === 1);
  check('Arjun loses access at once (404)', (await call('GET', `/v1/platform/crm/clients/${ONE}`, { token: A })).status === 404);
  check("Arjun's follow-up list no longer shows that client", (await call('GET', '/v1/platform/crm/follow-ups?view=completed', { token: A })).json.data.length === 0);
  const bPending = await call('GET', '/v1/platform/crm/follow-ups?view=pending', { token: B });
  check('the pending follow-up moved to Bina', bPending.json.data?.length === 1 && bPending.json.data[0].followUp.assignee?.id === B_ID, JSON.stringify(bPending.json.data?.map((x) => x.followUp.assignee)));
  const bTimeline = await call('GET', `/v1/platform/crm/clients/${ONE}/notes`, { token: B });
  check('Bina sees the full history, authors preserved', bTimeline.json.meta?.total === 5 && bTimeline.json.data.some((n) => n.author.name === 'Arjun Mehta'));
  const unassignedFilter = await call('GET', '/v1/platform/tenants?staffId=unassigned', { token: sa });
  check('client list filter: unassigned', unassignedFilter.json.data?.length === 1 && unassignedFilter.json.data[0]._id === TWO);
  const byStaff = await call('GET', `/v1/platform/tenants?staffId=${B_ID}`, { token: sa });
  check('client list filter: assigned staff', byStaff.json.data?.length === 1 && byStaff.json.data[0].assignedStaff?.id === B_ID);

  // ---------- activity tracking ----------
  const afterLogin = await tenants.findOne({ _id: one._id });
  check('client login recorded on the company (UTC)', afterLogin.activity?.lastLoginAt instanceof Date && Date.now() - afterLogin.activity.lastLoginAt.getTime() < 120_000);
  const membership = await db.db().collection('memberships').findOne({ tenantId: one._id, role: 'owner' });
  check('…and on that user in that company', membership.lastLoginAt instanceof Date);
  check('a sign-in also counts as activity', afterLogin.activity?.lastActiveAt instanceof Date && afterLogin.activity.lastActiveAt.getTime() >= afterLogin.activity.lastLoginAt.getTime());
  // Within 5 minutes of the sign-in, requests write nothing (the throttle remembers the sign-in).
  // The write itself after the interval is covered by tests/unit/crmActivity.test.ts.
  const hourAgo = new Date(Date.now() - 3600_000);
  await tenants.updateOne({ _id: one._id }, { $set: { 'activity.lastActiveAt': hourAgo } });
  const r1 = await call('GET', '/v1/app/customers', { token: O1 });
  await call('GET', '/v1/app/policies', { token: O1 });
  await new Promise((r) => setTimeout(r, 400));
  const throttled = (await tenants.findOne({ _id: one._id })).activity.lastActiveAt;
  check('requests within 5 minutes of the last write do not write again (throttled)', r1.status === 200 && throttled.getTime() === hourAgo.getTime(), String(throttled));
  await tenants.updateOne({ _id: one._id }, { $set: { 'activity.lastActiveAt': new Date() } });
  const never = await call('GET', '/v1/platform/tenants?activity=never', { token: sa });
  check('client list filter: never logged in', never.json.data?.length === 1 && never.json.data[0]._id === TWO, JSON.stringify(never.json.data?.map((t) => t.name)));
  const activeNow = await call('GET', '/v1/platform/tenants?activity=active&sort=recently_active', { token: sa });
  check('client list filter: active in the last 7 days', activeNow.json.data?.length === 1 && activeNow.json.data[0]._id === ONE && !!activeNow.json.data[0].activity.lastActiveAt);
  await tenants.updateOne({ _id: two._id }, { $set: { 'activity.lastActiveAt': new Date(Date.now() - 20 * 86400_000), 'activity.lastLoginAt': new Date(Date.now() - 20 * 86400_000) } });
  const inactive15 = await call('GET', '/v1/platform/tenants?activity=inactive_15', { token: sa });
  const inactive30 = await call('GET', '/v1/platform/tenants?activity=inactive_30', { token: sa });
  check('client list filter: inactive 15 / 30 days', inactive15.json.data?.length === 1 && inactive15.json.data[0]._id === TWO && inactive30.json.data?.length === 0);
  const least = await call('GET', '/v1/platform/tenants?sort=least_active', { token: sa });
  check('sort: least recently active first', least.json.data?.[0]?._id === TWO);
  const detail = await call('GET', `/v1/platform/tenants/${ONE}`, { token: sa });
  check('client page (super admin): activity, assigned staff, member sign-in', detail.status === 200 && !!detail.json.data.activity.lastLoginAt && detail.json.data.crm.assignedStaff?.name === 'Bina Rao' && detail.json.data.members.some((m) => m.lastLoginAt));
  const billingTrial = await call('GET', '/v1/platform/tenants?billing=trial', { token: sa });
  check('client list filter: trial', billingTrial.json.data?.length === 1 && billingTrial.json.data[0]._id === TWO);
  const search = await call('GET', '/v1/platform/tenants?search=owner2@insuraa', { token: sa });
  check("search by the owner's email", search.json.data?.length === 1 && search.json.data[0]._id === TWO);

  // ---------- overview ----------
  const overview = await call('GET', '/v1/platform/sales-overview?days=30', { token: sa });
  const perf = Object.fromEntries((overview.json.data?.performance ?? []).map((p) => [p.staff.name, p]));
  check(
    'sales overview from recorded data',
    overview.status === 200 && overview.json.data.staff.total === 3 && overview.json.data.clients.assigned === 1 && overview.json.data.clients.unassigned === 1 && overview.json.data.clients.neverLoggedIn === 0,
    JSON.stringify(overview.json.data?.clients)
  );
  check(
    'staff performance: contacted, completed, pending',
    perf['Arjun Mehta']?.clientsContacted === 1 && perf['Arjun Mehta']?.completedFollowUps === 1 && perf['Arjun Mehta']?.assignedClients === 0 && perf['Bina Rao']?.assignedClients === 1 && perf['Bina Rao']?.pendingFollowUps === 1,
    JSON.stringify(perf)
  );
  check('client with no interaction in 30 days counted', overview.json.data.clients.noRecentInteraction === 1);

  // ---------- deactivation ----------
  const deactivate = await call('PATCH', `/v1/platform/staff/${A_ID}/status`, { token: sa, body: { status: 'blocked' } });
  check('super admin deactivates Arjun', deactivate.status === 200 && deactivate.json.data.status === 'blocked');
  const oldToken = await call('GET', '/v1/platform/crm/dashboard', { token: A });
  check("the deactivated staff member's token stops working at once", oldToken.status === 401 || oldToken.status === 403, String(oldToken.status));
  check('deactivated staff cannot sign in', (await platformLogin('arjun@insuraa.com', 'ArjunOwn#2026')).status === 403);
  const toInactive = await call('POST', '/v1/platform/staff/assignments', { token: sa, body: { tenantIds: [TWO], staffId: A_ID } });
  check('cannot assign clients to a deactivated staff member → 400 STAFF_INACTIVE', toInactive.status === 400 && toInactive.json.code === 'STAFF_INACTIVE');
  const reset = await call('POST', `/v1/platform/staff/${B_ID}/password`, { token: sa, body: { password: 'NewTemp789' } });
  check('temporary password reset ends the staff sessions', reset.status === 200 && (await call('GET', '/v1/platform/crm/dashboard', { token: B })).status === 401);
  const notStaff = await call('PATCH', `/v1/platform/staff/${membership.userId.toString()}/status`, { token: sa, body: { status: 'blocked' } });
  check('staff routes cannot touch a client user → 404', notStaff.status === 404);
  const seeded = await platformLogin('sales@insuraa.com');
  check('seeded sales executive signs in without a forced password change', seeded.status === 200 && seeded.json.data.user.mustChangePassword === false);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  await db.close().catch(() => undefined);
  if (process.platform === 'win32') {
    try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  } else {
    server.kill('SIGTERM');
  }
  await rs.stop();
  process.exit(failures ? 1 : 0);
}
