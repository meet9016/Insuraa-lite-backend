/**
 * End-to-end HTTP test of Admin / Staff / Agent access, configurable Staff permissions, the Family
 * Group export and average, and field validation (npm run test:roles).
 *
 * Like the other e2e tests: its OWN in-memory MongoDB, the demo seed, the real server (port 5062),
 * NODE_ENV=test (never reads .env or a real database). Every restriction is tried as a direct API
 * call with a real token. Prints PASS/FAIL per check and exits non-zero on any failure.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5062;
const base = `http://localhost:${PORT}/api`;

try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it and retry.`);
  process.exit(1);
} catch {
  // nothing listening: good
}

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('insuraa_platform_roles_e2e_test');
const env = { ...process.env, PLATFORM_MONGODB_URI: uri, PORT: String(PORT), NODE_ENV: 'test', APP_ENV: 'test', JWT_EXPIRES_IN: '15m', RUN_JOBS: 'false', PINCODE_PROVIDER: 'disabled', AUTH_RATE_LIMIT_MAX_REQUESTS: '1000' };

await new Promise((resolve, reject) => {
  const seed = spawn('npx', ['tsx', 'src/scripts/seed.ts'], { cwd: backend, env, shell: true, stdio: 'ignore' });
  seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited with ${code}`))));
});
const server = spawn('npx', ['tsx', 'src/server.ts'], { cwd: backend, env, shell: true });
server.stdout.on('data', () => {});
server.stderr.on('data', (d) => { if (process.env.E2E_DEBUG) process.stderr.write(d); });
for (let i = 0; i < 60; i++) {
  try { await fetch(`${base}/health`); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
}

let failures = 0;
let passes = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`);
  if (cond) passes++;
  else failures++;
};
const tidOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).tid;
const call = async (method, p, { token, body, raw = false } = {}) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}`, 'X-Tenant-Id': tidOf(token) } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, text: await res.text(), headers: res.headers };
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const inviteTokenFor = async (to) => {
  const r = await fetch(`${base}/dev/outbox?to=${encodeURIComponent(to)}`).then((x) => x.json());
  const text = r.data?.find((m) => m.template === 'invitation')?.text ?? '';
  return decodeURIComponent(text.match(/invite\?token=([^\s]+)/)?.[1] ?? '');
};
const login = async (email, password = 'password123') => (await call('POST', '/v1/auth/login', { body: { email, password } })).json.data;
/** Invites and accepts; returns the new member's token and permissions. */
const join = async (owner, email, role, permissions) => {
  const inv = await call('POST', '/v1/app/team/invitations', { token: owner, body: { email, role, ...(permissions ? { permissions } : {}) } });
  if (inv.status !== 201) throw new Error(`invite ${email}: ${JSON.stringify(inv.json)}`);
  const inviteToken = await inviteTokenFor(email);
  const accepted = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: inviteToken, name: 'Test Person', password: 'test-pass-123' } });
  if (accepted.status >= 300) throw new Error(`accept ${email} (token length ${inviteToken.length}): ${JSON.stringify(accepted.json)}`);
  const session = await login(email, 'test-pass-123');
  if (!session?.tokens) throw new Error(`login ${email}: ${JSON.stringify(session)}`);
  return { token: session.tokens.accessToken, permissions: session.permissions };
};
const memberId = async (owner, email) => (await call('GET', '/v1/app/team', { token: owner })).json.data.find((m) => m.userId.email === email)?._id;
const statusOf = async (method, p, token, body) => (await call(method, p, { token, body })).status;

try {
  const owner = (await login('owner1@insuraa.com')).tokens.accessToken;
  const otherOwner = (await login('owner2@insuraa.com')).tokens.accessToken;
  await new MongoClient(uri).connect().then(async (c) => {
    await c.db().collection('tenants').updateMany({}, { $set: { 'limits.maxUsers': null, 'limits.maxCustomers': null } });
    await c.close();
  });

  // ---- one list, three roles ----
  const catalog = await call('GET', '/v1/app/team/permission-catalog', { token: owner });
  check('catalogue offers exactly Admin, Staff and Agent', catalog.status === 200 && catalog.json.data.roles.join() === 'admin,staff,agent', JSON.stringify(catalog.json).slice(0, 200));
  const team = await call('GET', '/v1/app/team', { token: owner });
  check('one team list carries role, permissions and profile', team.status === 200 && team.json.data.every((m) => Array.isArray(m.permissions) && 'profile' in m));
  check('the old separate staff list is gone', (await statusOf('GET', '/v1/app/staff', owner)) === 404);
  for (const role of ['manager', 'viewer', 'owner']) check(`"${role}" can no longer be given by invitation`, (await statusOf('POST', '/v1/app/team/invitations', owner, { email: `no.${role}@co.in`, role })) === 400);
  check('permissions cannot be attached to a non-Staff invitation', (await statusOf('POST', '/v1/app/team/invitations', owner, { email: 'no.perms@co.in', role: 'admin', permissions: ['customers.read'] })) === 400);

  // ---- Staff: only what the Admin chose, enforced on the API ----
  const limited = await join(owner, 'limited@co.in', 'staff', ['customers.read', 'policies.read']);
  check('invited Staff get exactly the chosen permissions', limited.permissions.slice().sort().join() === 'customers.read,policies.read', JSON.stringify(limited.permissions));
  check('Staff: allowed module opens', (await statusOf('GET', '/v1/app/customers', limited.token)) === 200);
  const blocked = [
    ['POST', '/v1/app/customers', { name: 'Nope Person', phone: '9876511111' }, 'create customer'],
    ['GET', '/v1/app/policies/export', undefined, 'export policies'],
    ['GET', '/v1/app/family-groups', undefined, 'open family groups'],
    ['GET', '/v1/app/family-groups/export', undefined, 'export family groups'],
    ['GET', '/v1/app/commissions', undefined, 'open commissions'],
    ['GET', '/v1/app/commissions/export', undefined, 'export commissions'],
    ['GET', '/v1/app/reports/policy-register/export', undefined, 'export a report'],
    ['GET', '/v1/app/billing', undefined, 'open billing'],
    ['GET', '/v1/app/billing/history', undefined, 'open billing history'],
    ['GET', '/v1/app/team', undefined, 'open staff and team'],
    ['GET', '/v1/app/agents', undefined, 'open agents'],
    ['POST', '/v1/app/team/invitations', { email: 'x@co.in', role: 'staff' }, 'invite someone'],
  ];
  for (const [method, url, body, label] of blocked) check(`Staff without permission cannot ${label} (403)`, (await statusOf(method, url, limited.token, body)) === 403);

  const limitedId = await memberId(owner, 'limited@co.in');
  check('Staff cannot change their own permissions', (await statusOf('PATCH', `/v1/app/team/${limitedId}/permissions`, limited.token, { permissions: ['billing.read'] })) === 403);
  const widened = await call('PATCH', `/v1/app/team/${limitedId}/permissions`, { token: owner, body: { permissions: ['customers.read', 'customers.create', 'policies.read', 'policies.export'] } });
  check('Admin widens Staff access', widened.status === 200 && widened.json.data.permissions.includes('customers.create'), JSON.stringify(widened.json).slice(0, 200));
  check('a new permission works at once (same token)', (await statusOf('POST', '/v1/app/customers', limited.token, { name: 'Allowed Person', phone: '9876511112' })) === 201);
  check('export works once granted', (await statusOf('GET', '/v1/app/policies/export', limited.token)) === 200);
  await call('PATCH', `/v1/app/team/${limitedId}/permissions`, { token: owner, body: { permissions: ['policies.read'] } });
  check('a removed permission stops at once (same token)', (await statusOf('GET', '/v1/app/customers', limited.token)) === 403);

  // ---- no escalation ----
  const lead = await join(owner, 'lead@co.in', 'staff', ['team.read', 'staff.read', 'team.invite', 'team.manage', 'customers.read']);
  check('Staff cannot grant what they do not hold', (await call('PATCH', `/v1/app/team/${limitedId}/permissions`, { token: lead.token, body: { permissions: ['policies.read', 'billing.read'] } })).json.code === 'PERMISSION_ESCALATION');
  check('Staff cannot invite with more than they hold', (await call('POST', '/v1/app/team/invitations', { token: lead.token, body: { email: 'esc1@co.in', role: 'staff', permissions: ['billing.read'] } })).json.code === 'PERMISSION_ESCALATION');
  check('Staff cannot invite an Admin', (await statusOf('POST', '/v1/app/team/invitations', lead.token, { email: 'esc2@co.in', role: 'admin' })) === 403);
  check('Staff cannot promote someone to Admin', (await statusOf('PATCH', `/v1/app/team/${limitedId}/role`, lead.token, { role: 'admin' })) === 403);
  const ownerId = await memberId(owner, 'owner1@insuraa.com');
  check('Staff cannot remove the owner', [400, 403].includes(await statusOf('DELETE', `/v1/app/team/${ownerId}`, lead.token)));
  check('tenant isolation: another company cannot edit this member', (await statusOf('PATCH', `/v1/app/team/${limitedId}/permissions`, otherOwner, { permissions: ['billing.read'] })) === 404);

  // ---- Admin and Agent ----
  const admin = await join(owner, 'admin2@co.in', 'admin');
  check('Admin manages the team and reads billing', (await statusOf('GET', '/v1/app/team', admin.token)) === 200 && (await statusOf('GET', '/v1/app/billing', admin.token)) === 200);
  check("an Admin's access is not limited through permissions", (await statusOf('PATCH', `/v1/app/team/${await memberId(owner, 'admin2@co.in')}/permissions`, owner, { permissions: [] })) === 400);
  const agent = await join(owner, 'agent9@co.in', 'agent');
  check('Agent keeps their own work: policies, customers, exports', (await statusOf('GET', '/v1/app/policies', agent.token)) === 200 && (await statusOf('GET', '/v1/app/customers', agent.token)) === 200 && (await statusOf('GET', '/v1/app/policies/export', agent.token)) === 200);
  check('Agent cannot open billing, team or agents', (await statusOf('GET', '/v1/app/billing', agent.token)) === 403 && (await statusOf('GET', '/v1/app/team', agent.token)) === 403 && (await statusOf('GET', '/v1/app/agents', agent.token)) === 403);
  const agentPerms = await call('PATCH', `/v1/app/team/${await memberId(owner, 'agent9@co.in')}/permissions`, { token: owner, body: { grants: ['billing.read', 'team.manage'], denials: [] } });
  check('Agent can never be given company-wide access', agentPerms.status === 200 && !agentPerms.json.data.permissions.includes('billing.read') && !agentPerms.json.data.permissions.includes('team.manage'));

  // ---- existing members are not affected ----
  const legacy = await join(owner, 'legacy@co.in', 'staff');
  await new MongoClient(uri).connect().then(async (c) => {
    const user = await c.db().collection('users').findOne({ email: 'legacy@co.in' });
    await c.db().collection('memberships').updateOne({ userId: user._id, tenantId: await c.db().collection('tenants').findOne({ _id: (await c.db().collection('memberships').findOne({ userId: user._id })).tenantId }).then((t) => t._id) }, { $set: { role: 'manager' } });
    await c.close();
  });
  check('an existing manager keeps their access (e.g. commissions, delete)', (await statusOf('GET', '/v1/app/commissions', legacy.token)) === 200 && (await call('GET', '/v1/app/team', { token: owner })).json.data.find((m) => m.userId.email === 'legacy@co.in').permissions.includes('customers.delete'));

  // ---- Family groups: average and export from real records ----
  const tag = 'Zqfam';
  const before = (await call('GET', '/v1/app/family-groups/summary', { token: owner })).json.data;
  const person = (name, relationship) => ({ name: `${tag} ${name}`, relationship });
  await call('POST', '/v1/app/family-groups', { token: owner, body: { name: `${tag} Large`, members: [person('A', 'Self'), person('B', 'Wife'), person('C', 'Son')] } });
  await call('POST', '/v1/app/family-groups', { token: owner, body: { name: `${tag} Small`, members: [person('D', 'Self'), person('E', 'Mother')] } });
  const after = (await call('GET', '/v1/app/family-groups/summary', { token: owner })).json.data;
  const expected = Math.round(((before.members + 5) / (before.families + 2)) * 10) / 10;
  check('average family size = members / families', after.families === before.families + 2 && after.members === before.members + 5 && after.averageSize === expected, JSON.stringify({ before, after, expected }));
  const csv = async (query) => (await call('GET', `/v1/app/family-groups/export${query}`, { token: owner, raw: true }));
  const rowsOf = (r) => r.text.replace(/^﻿/, '').trim().split('\r\n');
  const all = await csv(`?search=${tag}`);
  check('export returns a CSV file', all.status === 200 && (all.headers.get('content-type') ?? '').includes('text/csv') && (all.headers.get('content-disposition') ?? '').includes('family-groups-'));
  check('export holds the real members (header + 5)', rowsOf(all).length === 6 && all.text.includes(`${tag} Large`) && all.text.includes(`${tag} E`), all.text.slice(0, 300));
  const large = await csv(`?search=${tag}&size=large`);
  check('export follows the size filter', rowsOf(large).length === 4 && !large.text.includes(`${tag} Small`), large.text.slice(0, 300));
  const none = await csv('?search=nothing-matches-this');
  check('export with no match is just the header', none.status === 200 && rowsOf(none).length === 1);
  check('export refuses an invalid filter', (await csv('?size=bogus')).status === 400);
  check("export never contains another company's families", !(await call('GET', `/v1/app/family-groups/export?search=${tag}`, { token: otherOwner, raw: true })).text.includes(tag));
  const others = (await call('GET', '/v1/app/family-groups?limit=100', { token: otherOwner })).json.data;
  for (const g of others) await call('DELETE', `/v1/app/family-groups/${g._id}`, { token: otherOwner });
  const empty = (await call('GET', '/v1/app/family-groups/summary', { token: otherOwner })).json.data;
  check('no families: average is 0', empty.families === 0 && empty.averageSize === 0, JSON.stringify(empty));

  // ---- Validation on direct API calls ----
  const customer = (over) => ({ name: 'Valid Person', phone: '9876522222', ...over });
  for (const phone of ['12345', '98765432101', 'abcdefghij', '1234567890', '+1 415 555 2671']) check(`customer mobile "${phone}" refused`, (await statusOf('POST', '/v1/app/customers', owner, customer({ phone }))) === 400);
  for (const phone of ['9876522223', '+91 98765 22224', '098765-22225', 'XXXXXX2226']) check(`customer mobile "${phone}" accepted`, (await statusOf('POST', '/v1/app/customers', owner, customer({ phone }))) === 201);
  const invalid = [
    ['email', { email: 'not-an-email' }],
    ['PAN', { pan: 'ABC123' }],
    ['Aadhaar', { aadhaar: '1234' }],
    ['pincode', { address: { zipCode: '012345' } }],
    ['future date of birth', { dateOfBirth: '2999-01-01' }],
    ['one-letter name', { name: 'A' }],
    ['weight', { weightKg: -5 }],
  ];
  for (const [label, over] of invalid) check(`customer ${label} refused`, (await statusOf('POST', '/v1/app/customers', owner, customer(over))) === 400);
  check('agent mobile refused', (await statusOf('POST', '/v1/app/agents', owner, { firstName: 'Bad', workPhone: '12345' })) === 400);
  check('agent pincode refused', (await statusOf('POST', '/v1/app/agents', owner, { firstName: 'Bad', pincode: '012345' })) === 400);
  const ownerUserId = (await call('GET', '/v1/app/team', { token: owner })).json.data.find((m) => m.userId.email === 'owner1@insuraa.com').userId._id;
  check('staff work phone refused', (await statusOf('PUT', `/v1/app/staff/${ownerUserId}/profile`, owner, { workPhone: '123' })) === 400);
  check('staff future joining date refused', (await statusOf('PUT', `/v1/app/staff/${ownerUserId}/profile`, owner, { joiningDate: '2999-01-01' })) === 400);
  check('family mobile refused', (await statusOf('POST', '/v1/app/family-groups', owner, { name: 'Bad Family', primaryContactMobile: '12345' })) === 400);
  check('invitation email refused', (await statusOf('POST', '/v1/app/team/invitations', owner, { email: 'nope', role: 'staff' })) === 400);
  check('profile phone refused', (await statusOf('PATCH', '/v1/auth/me', owner, { phone: '12345' })) === 400);
  const policy = (over) => ({ policyNumber: 'VAL-001', customerId: '0'.repeat(24), type: 'Health', insurer: 'Test Insurer', sumInsuredPaise: 100000, premiumPaise: 1000, startDate: '2026-01-01', endDate: '2027-01-01', ...over });
  check('negative premium refused', (await statusOf('POST', '/v1/app/policies', owner, policy({ premiumPaise: -1 }))) === 400);
  check('GST above 100% refused', (await statusOf('POST', '/v1/app/policies', owner, policy({ gstPercent: 101 }))) === 400);
  check('insured age above 120 refused', (await statusOf('POST', '/v1/app/policies', owner, policy({ insuredPersons: [{ name: 'A', age: 121 }] }))) === 400);
  check('future insured date of birth refused', (await statusOf('POST', '/v1/app/policies', owner, policy({ insuredPersons: [{ name: 'A', dateOfBirth: '2999-01-01' }] }))) === 400);
} catch (error) {
  check('test run finished without an error', false, error?.stack ?? String(error));
} finally {
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' });
    else server.kill();
  } catch { /* already stopped */ }
  await rs.stop();
}

console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nAll ${passes} role, export and validation checks passed`);
process.exit(failures ? 1 : 0);
