/**
 * End-to-end HTTP test of agents and policy visibility (npm run test:agents).
 *
 * Like multiTenant.e2e.mjs: its OWN in-memory MongoDB, the demo seed, the real server (port 5056),
 * NODE_ENV=test (never reads .env or a real database). Checks over HTTP, with real tokens:
 *   - an agent invited by two companies gets "Which company?" at login; one company -> straight in
 *   - Policy 101 -> Agent 1, 102 -> Agent 2, 103 -> no agent: each agent sees only their own, in the
 *     list, details, search, export, dashboard summary, follow-ups and commissions; direct API calls
 *     for another agent's or another company's policy are refused
 *   - agents can't assign policies; they read only the customers of their own policies (Phase 3);
 *     the company is never taken from the request
 *   - cross-company assignment is refused; a deactivated agent loses access at once and can't be
 *     given policies; an agent with no company gets NO_WORKSPACE at login
 * Prints PASS/FAIL per check and exits non-zero on any failure.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5056;
const base = `http://localhost:${PORT}/api`;

try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it and retry.`);
  process.exit(1);
} catch {
  // nothing listening: good
}

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('insuraa_platform_agents_e2e_test');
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
const call = async (method, p, { token, body, headers = {}, raw = false } = {}) => {
  const tid = token ? tidOf(token) : undefined;
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(tid ? { 'X-Tenant-Id': tid } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, text: await res.text() };
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const inviteTokenFor = async (to) => {
  const r = await fetch(`${base}/dev/outbox?to=${encodeURIComponent(to)}`).then((x) => x.json());
  const text = r.data?.find((m) => m.template === 'invitation')?.text ?? '';
  return decodeURIComponent(text.match(/invite\?token=([^\s]+)/)?.[1] ?? '');
};
const login = (email, password = 'password123') => call('POST', '/v1/auth/login', { body: { email, password } });
const inFuture = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

try {
  const owner1 = (await login('owner1@insuraa.com')).json.data.tokens.accessToken;
  const owner2 = (await login('owner2@insuraa.com')).json.data.tokens.accessToken;
  const companyOne = tidOf(owner1);
  const companyTwo = tidOf(owner2);

  // ---- agents join by invitation (agent role) ----
  check('owner invites an agent', (await call('POST', '/v1/app/team/invitations', { token: owner1, body: { email: 'agent.one@co.in', role: 'agent' } })).status === 201);
  const a1Accept = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await inviteTokenFor('agent.one@co.in'), name: 'Agent One', password: 'agent-one-pass' } });
  check('agent accepts and sets their own password', a1Accept.status === 200 || a1Accept.status === 201, JSON.stringify(a1Accept.json));
  await call('POST', '/v1/app/team/invitations', { token: owner1, body: { email: 'agent.two@co.in', role: 'agent' } });
  await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await inviteTokenFor('agent.two@co.in'), name: 'Agent Two', password: 'agent-two-pass' } });
  // Company Two also takes Agent One on (an existing login).
  await call('POST', '/v1/app/team/invitations', { token: owner2, body: { email: 'agent.one@co.in', role: 'agent' } });
  const a1Second = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'existing', token: await inviteTokenFor('agent.one@co.in'), email: 'agent.one@co.in', password: 'agent-one-pass' } });
  check('the same agent joins a second company with their existing login', a1Second.status === 200 || a1Second.status === 201, JSON.stringify(a1Second.json));

  // ---- login and company selection ----
  const a1Login = await login('agent.one@co.in', 'agent-one-pass');
  check('agent with two companies -> "which company?" picker', a1Login.json.data?.next === 'select_tenant' && a1Login.json.data.workspaces.length === 2 && a1Login.json.data.workspaces.every((w) => w.role === 'agent'), JSON.stringify(a1Login.json));
  const pick = await call('POST', '/v1/auth/select-tenant', { body: { selectionToken: a1Login.json.data.selectionToken, tenantId: companyOne } });
  check('agent proceeds into the chosen company', pick.status === 200 && pick.json.data.tenant.id === companyOne);
  const agent1 = pick.json.data.tokens.accessToken;
  const agent1Id = pick.json.data.user._id ?? pick.json.data.user.id;
  const a2Login = await login('agent.two@co.in', 'agent-two-pass');
  check('agent with one company goes straight in', a2Login.json.data?.next === 'app');
  const agent2 = a2Login.json.data.tokens.accessToken;
  const agent2Id = a2Login.json.data.user._id ?? a2Login.json.data.user.id;
  const ap = pick.json.data.permissions;
  check('agent permissions: own policies, customers, follow-ups, commissions; nothing company-wide', ap.includes('policies.read') && ap.includes('customers.read') && !ap.includes('customers.delete') && !ap.includes('policies.create') && !ap.includes('policies.assign') && !ap.includes('claims.read'), JSON.stringify(ap));

  // ---- three policies in Company One ----
  const customer = await call('POST', '/v1/app/customers', { token: owner1, body: { name: 'Ravi Kumar', phone: '9876500011' } });
  const customerId = customer.json.data?._id;
  const mk = (n) => call('POST', '/v1/app/policies', { token: owner1, body: { policyNumber: n, customerId, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 50_000_000, premiumPaise: 4_252_700, netPremiumPaise: 3_604_000, startDate: inFuture(-30), endDate: inFuture(330), activate: true } });
  const p101 = (await mk('E2E-101')).json.data?._id;
  const p102 = (await mk('E2E-102')).json.data?._id;
  const p103 = (await mk('E2E-103')).json.data?._id;
  check('three policies created', !!(p101 && p102 && p103));

  const as1 = await call('POST', `/v1/app/policies/${p101}/agent`, { token: owner1, body: { agentId: agent1Id } });
  check('admin assigns 101 -> Agent One', as1.status === 200 && as1.json.data.agent?.name === 'Agent One', JSON.stringify(as1.json));
  await call('POST', `/v1/app/policies/${p102}/agent`, { token: owner1, body: { agentId: agent2Id } });
  const options = await call('GET', '/v1/app/agents/options', { token: owner1 });
  check('assign dialog lists the two active agents', options.json.data?.length === 2);

  // ---- visibility ----
  const l1 = await call('GET', '/v1/app/policies', { token: agent1 });
  check('Agent One sees only 101', JSON.stringify(l1.json.data?.map((p) => p.policyNumber)) === '["E2E-101"]', JSON.stringify(l1.json.data?.map((p) => p.policyNumber)));
  const l2 = await call('GET', '/v1/app/policies', { token: agent2 });
  check('Agent Two sees only 102', JSON.stringify(l2.json.data?.map((p) => p.policyNumber)) === '["E2E-102"]');
  const all = await call('GET', '/v1/app/policies', { token: owner1 });
  check('admin sees all three', all.json.meta?.total === 3);
  check("direct GET of Agent Two's policy -> 404", (await call('GET', `/v1/app/policies/${p102}`, { token: agent1 })).status === 404);
  check('direct GET of the unassigned policy -> 404', (await call('GET', `/v1/app/policies/${p103}`, { token: agent1 })).status === 404);
  check('search does not reach other agents\' policies', (await call('GET', '/v1/app/policies?search=E2E', { token: agent1 })).json.meta?.total === 1);
  check("filtering by the other agent's id returns nothing", (await call('GET', `/v1/app/policies?agentId=${agent2Id}`, { token: agent1 })).json.meta?.total === 0);
  const csv = await call('GET', '/v1/app/policies/export', { token: agent1, raw: true });
  check('export holds only own policies', csv.status === 200 && csv.text.trim().split('\r\n').length === 2 && csv.text.includes('E2E-101') && !csv.text.includes('E2E-102'));
  check('dashboard counts only own policies', (await call('GET', '/v1/app/policies/summary', { token: agent1 })).json.data?.totals.policies === 1);
  check('agent cannot assign policies (403)', (await call('POST', `/v1/app/policies/${p101}/agent`, { token: agent1, body: { agentId: agent1Id } })).status === 403);
  const agentCustomers = await call('GET', '/v1/app/customers', { token: agent1 });
  check('agent reads only the customers of their own policies', agentCustomers.status === 200 && agentCustomers.json.data.length === 1 && agentCustomers.json.data[0]._id === customerId, JSON.stringify(agentCustomers.json));
  const stranger = await call('POST', '/v1/app/customers', { token: owner1, body: { name: 'Not Their Customer', phone: '9876500019' } });
  check("agent cannot open a company customer that isn't theirs (404)", (await call('GET', `/v1/app/customers/${stranger.json.data?._id}`, { token: agent1 })).status === 404);
  check('agent cannot delete customers (403)', (await call('DELETE', `/v1/app/customers/${customerId}`, { token: agent1 })).status === 403);
  check('agent cannot edit another agent\'s policy (403/404)', [403, 404].includes((await call('PATCH', `/v1/app/policies/${p102}`, { token: agent1, body: { notes: 'x' } })).status));

  // ---- follow-ups and commissions through the API ----
  const fu = await call('POST', '/v1/app/follow-ups', { token: agent1, body: { policyId: p101, date: inFuture(2), time: '11:00', notes: 'Renewal call' } });
  check('agent schedules a follow-up on their own policy', fu.status === 201 && fu.json.data.createdBy?.name === 'Agent One', JSON.stringify(fu.json));
  check("agent can't schedule on another agent's policy (404)", (await call('POST', '/v1/app/follow-ups', { token: agent1, body: { policyId: p102, date: inFuture(2), time: '11:00' } })).status === 404);
  const otherFu = await call('POST', '/v1/app/follow-ups', { token: owner1, body: { policyId: p102, date: inFuture(3), time: '10:00' } });
  check("agent can't cancel another agent's follow-up (404)", (await call('POST', `/v1/app/follow-ups/${otherFu.json.data._id}/cancel`, { token: agent1, body: {} })).status === 404);
  check('agent follow-up list holds only own', (await call('GET', '/v1/app/follow-ups?view=all', { token: agent1 })).json.data?.followUps.length === 1);
  const cm = await call('POST', '/v1/app/commissions', { token: owner1, body: { policyId: p102, premiumBasis: 'Net', calculation: 'Percentage', ratePercent: 10, tdsPercent: 5 } });
  check('commission calculated by the server (Rs 36,040 x 10% - 5% TDS = Rs 3,423.80)', cm.status === 201 && cm.json.data.payoutPaise === 342_380, JSON.stringify(cm.json));
  check("Agent One can't see Agent Two's commission", (await call('GET', `/v1/app/commissions/${cm.json.data._id}`, { token: agent1 })).status === 404);
  check('agent cannot add commissions (403)', (await call('POST', '/v1/app/commissions', { token: agent1, body: { policyId: p101, premiumBasis: 'Net', calculation: 'Fixed', fixedPaise: 100, tdsPercent: 0 } })).status === 403);
  check('agent cannot approve commissions (403)', (await call('POST', `/v1/app/commissions/${cm.json.data._id}/status`, { token: agent2, body: { status: 'Approved' } })).status === 403);

  // ---- company context ----
  check('a token for one company with another company in X-Tenant-Id is refused (409)', (await call('GET', '/v1/app/policies', { token: agent1, headers: { 'X-Tenant-Id': companyTwo } })).status === 409);
  const sw = await call('POST', '/v1/auth/switch-tenant', { token: agent1, body: { tenantId: companyTwo } });
  check('agent switches to their other company', sw.status === 200 && sw.json.data.tenant.id === companyTwo, JSON.stringify(sw.json));
  const agent1InTwo = sw.json.data.tokens.accessToken;
  check("in Company Two, Company One's policy is not found", (await call('GET', `/v1/app/policies/${p101}`, { token: agent1InTwo })).status === 404);
  check('in Company Two, the agent sees no policies', (await call('GET', '/v1/app/policies', { token: agent1InTwo })).json.meta?.total === 0);
  check('switching to a company the agent is not in is refused', (await call('POST', '/v1/auth/switch-tenant', { token: agent2, body: { tenantId: companyTwo } })).status === 403);

  // ---- cross-company assignment and deactivation ----
  const two = await call('POST', '/v1/app/customers', { token: owner2, body: { name: 'Two Customer', phone: '9876500022' } });
  const p201 = (await call('POST', '/v1/app/policies', { token: owner2, body: { policyNumber: 'E2E-201', customerId: two.json.data?._id, type: 'Motor', insurer: 'ICICI Lombard', sumInsuredPaise: 60_000_000, premiumPaise: 1_200_000, startDate: inFuture(-1), endDate: inFuture(360) } })).json.data?._id;
  const cross = await call('POST', `/v1/app/policies/${p201}/agent`, { token: owner2, body: { agentId: agent2Id } });
  check("Company Two can't assign Company One's agent", cross.status === 400 && cross.json.code === 'AGENT_NOT_FOUND', JSON.stringify(cross.json));
  const off = await call('POST', `/v1/app/agents/${agent2Id}/status`, { token: owner1, body: { status: 'inactive' } });
  check('admin deactivates Agent Two', off.status === 200 && off.json.data.status === 'inactive');
  check("Agent Two's existing token is refused at once (NOT_A_MEMBER)", (await call('GET', '/v1/app/policies', { token: agent2 })).json.code === 'NOT_A_MEMBER');
  const inactive = await call('POST', `/v1/app/policies/${p103}/agent`, { token: owner1, body: { agentId: agent2Id } });
  check('an inactive agent cannot be given policies', inactive.status === 400 && inactive.json.code === 'AGENT_INACTIVE');
  const none = await login('agent.two@co.in', 'agent-two-pass');
  check('an agent with no active company gets NO_WORKSPACE at login', none.status === 403 && none.json.code === 'NO_WORKSPACE', JSON.stringify(none.json));
  const on = await call('POST', `/v1/app/agents/${agent2Id}/status`, { token: owner1, body: { status: 'active' } });
  check('admin reactivates Agent Two', on.json.data?.status === 'active');
  check('Agent Two can sign in again', (await login('agent.two@co.in', 'agent-two-pass')).json.data?.next === 'app');
  const history = await call('GET', `/v1/app/policies/${p101}`, { token: owner1 });
  check('assignment history records the change and who made it', history.json.data?.agentHistory?.[0]?.toName === 'Agent One' && !!history.json.data.agentHistory[0].by, JSON.stringify(history.json.data?.agentHistory));
} catch (error) {
  failures++;
  console.error(error);
} finally {
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll agent checks passed');
  // Kill the whole process tree (npx -> tsx -> node) so nothing keeps listening on the test port.
  if (process.platform === 'win32') {
    try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  } else {
    server.kill('SIGTERM');
  }
  await rs.stop({ doCleanup: true, force: true }).catch(() => undefined);
  process.exit(failures ? 1 : 0);
}
