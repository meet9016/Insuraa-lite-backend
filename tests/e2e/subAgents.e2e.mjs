/**
 * End-to-end HTTP test of the Agent Master, sub-agents and the phase 2 rules (npm run test:sub-agents).
 *
 * Like agents.e2e.mjs: its OWN in-memory MongoDB, the demo seed, the real server (port 5057),
 * NODE_ENV=test (never reads .env or a real database). Checks over HTTP, with real tokens:
 *   - Create sub-agent (a record, no login) and assign policies to it at once; send a login
 *     invitation later; on acceptance the agent sees the policies already assigned to the record
 *   - a parent agent sees their sub-agents' policies and follow-ups; a sub-agent only their own;
 *     commissions stay each agent's own; the agent dashboard counts only authorised records
 *   - agents cannot upload PDFs or create policies (extraction and policy APIs refuse), nor create
 *     agents, assign policies, open billing or family groups
 *   - the removed policy status actions (Lapsed, Cancelled) are refused; claims still work
 *   - family groups: create with policies, suggestions, summary and export
 * Prints PASS/FAIL per check and exits non-zero on any failure.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5057;
const base = `http://localhost:${PORT}/api`;

try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it and retry.`);
  process.exit(1);
} catch {
  // nothing listening: good
}

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('insuraa_platform_sub_agents_e2e_test');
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
    headers: { ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(tid ? { 'X-Tenant-Id': tid } : {}), ...headers },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, text: await res.text() };
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const inviteTokenFor = async (to) => {
  const r = await fetch(`${base}/dev/outbox?to=${encodeURIComponent(to)}`).then((x) => x.json());
  const text = [...(r.data ?? [])].reverse().find((m) => m.template === 'invitation')?.text ?? '';
  return decodeURIComponent(text.match(/invite\?token=([^\s]+)/)?.[1] ?? '');
};
const login = (email, password = 'password123') => call('POST', '/v1/auth/login', { body: { email, password } });
const inFuture = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

try {
  const owner1 = (await login('owner1@insuraa.com')).json.data.tokens.accessToken;
  const owner2 = (await login('owner2@insuraa.com')).json.data.tokens.accessToken;

  // ---- Agent Master: a main agent (with a login invitation) and a sub-agent (record only) ----
  const main = await call('POST', '/v1/app/agents', { token: owner1, body: { firstName: 'Harshit', lastName: 'Kapadia', contactEmail: 'harshit.main@co.in', workPhone: '9909929293', pincode: '395003', agentCode: 'AG100', sendInvite: true } });
  check('owner creates a main agent and sends a login invitation', main.status === 201 && main.json.data?.login === 'invited', JSON.stringify(main.json));
  const mainId = main.json.data?.userId;
  const sub = await call('POST', '/v1/app/agents', { token: owner1, body: { firstName: 'Sunil', lastName: 'Shah', workPhone: '9811122233', agentCode: 'AG101', parentAgentId: mainId } });
  check('owner creates a sub-agent under the main agent (no login)', sub.status === 201 && sub.json.data?.login === 'none' && sub.json.data?.parent?.userId === mainId, JSON.stringify(sub.json));
  const subId = sub.json.data?.userId;
  check('duplicate agent code refused', (await call('POST', '/v1/app/agents', { token: owner1, body: { firstName: 'Dup', agentCode: 'ag100' } })).json.code === 'DUPLICATE');
  check('a sub-agent cannot have sub-agents', (await call('POST', '/v1/app/agents', { token: owner1, body: { firstName: 'Third', parentAgentId: subId } })).json.code === 'INVALID_PARENT');

  // ---- policies assigned before anyone logs in ----
  const customer = await call('POST', '/v1/app/customers', { token: owner1, body: { name: 'Rajesh Kapadia', phone: '9876543210' } });
  const son = await call('POST', '/v1/app/customers', { token: owner1, body: { name: 'Harshit Kapadia', phone: '9876543210' } });
  const mk = (n, customerId, extra = {}) => call('POST', '/v1/app/policies', { token: owner1, body: { policyNumber: n, customerId, type: 'Health', insurer: 'Star Health', sumInsuredPaise: 50_000_000, premiumPaise: 3_000_000, netPremiumPaise: 2_542_400, startDate: inFuture(-30), endDate: inFuture(330), activate: true, ...extra } });
  const p1 = (await mk('SUB-1', customer.json.data._id)).json.data?._id;
  const p2 = (await mk('SUB-2', son.json.data._id, { insuredPersons: [{ name: 'Harshit Kapadia', relationship: 'Self' }, { name: 'Rajesh Kapadia', relationship: 'Father' }] })).json.data?._id;
  const p3 = (await mk('SUB-3', customer.json.data._id, { insurer: 'ICICI Lombard' })).json.data?._id;
  check('policy assigned to the main agent', (await call('POST', `/v1/app/policies/${p1}/agent`, { token: owner1, body: { agentId: mainId } })).json.data?.agent?.name === 'Harshit Kapadia');
  check('policy assigned to the sub-agent (no login yet)', (await call('POST', `/v1/app/policies/${p2}/agent`, { token: owner1, body: { agentId: subId } })).json.data?.agent?.name === 'Sunil Shah');

  // ---- logins: the main agent accepts; the sub-agent is invited later ----
  const acceptMain = await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await inviteTokenFor('harshit.main@co.in'), name: 'Harshit K', password: 'main-agent-pass' } });
  check('main agent accepts the invitation', acceptMain.status === 200 || acceptMain.status === 201, JSON.stringify(acceptMain.json));
  const mainTok = (await login('harshit.main@co.in', 'main-agent-pass')).json.data?.tokens?.accessToken;
  const mainList = await call('GET', '/v1/app/policies', { token: mainTok });
  check('main agent sees their own and their sub-agent’s policies, not others', JSON.stringify(mainList.json.data?.map((p) => p.policyNumber).sort()) === JSON.stringify(['SUB-1', 'SUB-2']), JSON.stringify(mainList.json.data?.map((p) => p.policyNumber)));
  check('main agent opens the sub-agent’s policy', (await call('GET', `/v1/app/policies/${p2}`, { token: mainTok })).status === 200);
  check('main agent cannot open an unassigned policy (404)', (await call('GET', `/v1/app/policies/${p3}`, { token: mainTok })).status === 404);
  const inv = await call('POST', `/v1/app/agents/${subId}/invite`, { token: owner1, body: { email: 'sunil.sub@co.in' } });
  check('owner sends the sub-agent a login invitation later', inv.status === 200 && inv.json.data?.login === 'invited', JSON.stringify(inv.json));
  await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await inviteTokenFor('sunil.sub@co.in'), name: 'Sunil S', password: 'sub-agent-pass' } });
  const subTok = (await login('sunil.sub@co.in', 'sub-agent-pass')).json.data?.tokens?.accessToken;
  const subList = await call('GET', '/v1/app/policies', { token: subTok });
  check('after accepting, the sub-agent sees the policy already assigned to their record', JSON.stringify(subList.json.data?.map((p) => p.policyNumber)) === JSON.stringify(['SUB-2']), JSON.stringify(subList.json));
  check('the sub-agent cannot open the parent’s policy (404)', (await call('GET', `/v1/app/policies/${p1}`, { token: subTok })).status === 404);
  const record = await call('GET', `/v1/app/agents/${subId}`, { token: owner1 });
  check('the agent record now shows a login, same agent id', record.json.data?.login === 'active' && record.json.data?.userId === subId, JSON.stringify(record.json.data));

  // ---- what agents may not do ----
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from('%PDF-1.4\n%%EOF')], { type: 'application/pdf' }), 'x.pdf');
  // Policy credits phase: agents may upload, but only with credits their company allocated (none yet).
  const noCredit = await call('POST', '/v1/app/policy-extractions', { token: subTok, body: fd, headers: { 'Idempotency-Key': 'agent-upload-0001' } });
  check('agent without allocated credits cannot upload a policy PDF', [403, 503].includes(noCredit.status), JSON.stringify(noCredit.json));
  check('agent sees their own (empty) credits in the upload settings', (await call('GET', '/v1/app/policy-extractions/config', { token: mainTok })).json.data?.credits?.scope === 'agent');
  check('agent cannot create a policy by hand (403)', (await call('POST', '/v1/app/policies', { token: mainTok, body: { policyNumber: 'AG-X', customerId: customer.json.data._id, type: 'Health', insurer: 'X', sumInsuredPaise: 1, premiumPaise: 1, startDate: inFuture(1), endDate: inFuture(300) } })).status === 403);
  check('agent cannot create sub-agents (403)', (await call('POST', '/v1/app/agents', { token: mainTok, body: { firstName: 'X' } })).status === 403);
  check('agent cannot reassign policies (403)', (await call('POST', `/v1/app/policies/${p2}/agent`, { token: mainTok, body: { agentId: mainId } })).status === 403);
  check('agent cannot open billing (403)', (await call('GET', '/v1/app/billing', { token: subTok })).status === 403);
  const agentFamilies = await call('GET', '/v1/app/family-groups', { token: subTok });
  check('agent sees only their own family groups (none yet)', agentFamilies.status === 200 && agentFamilies.json.meta?.total === 0, JSON.stringify(agentFamilies.json));

  // ---- follow-ups, commissions, dashboard within the hierarchy ----
  const fu = await call('POST', '/v1/app/follow-ups', { token: subTok, body: { policyId: p2, date: inFuture(2), time: '10:30', type: 'Renewal', priority: 'High' } });
  check('sub-agent schedules a follow-up on their policy', fu.status === 201 && fu.json.data?.type === 'Renewal', JSON.stringify(fu.json));
  const mainFu = await call('GET', '/v1/app/follow-ups?view=open', { token: mainTok });
  check('the parent agent sees the sub-agent’s follow-up', mainFu.json.data?.followUps?.some((f) => f._id === fu.json.data?._id));
  await call('POST', '/v1/app/follow-ups', { token: mainTok, body: { policyId: p1, date: inFuture(3), time: '11:00' } });
  const subFu = await call('GET', '/v1/app/follow-ups?view=all', { token: subTok });
  check('the sub-agent does not see the parent’s follow-up', subFu.json.data?.followUps?.every((f) => f.policyId === p2));
  await call('POST', '/v1/app/commissions', { token: owner1, body: { policyId: p2, premiumBasis: 'Net', calculation: 'Percentage', ratePercent: 10, tdsPercent: 5 } });
  const mainCm = await call('GET', '/v1/app/commissions', { token: mainTok });
  check('commission records stay each agent’s own (parent sees none of the sub-agent’s)', (mainCm.json.data?.commissions ?? []).length === 0, JSON.stringify(mainCm.json.data));
  const subCm = await call('GET', '/v1/app/commissions', { token: subTok });
  check('the sub-agent sees their own commission', (subCm.json.data?.commissions ?? []).length === 1);
  const dash = await call('GET', '/v1/app/agents/me/dashboard', { token: mainTok });
  check('agent dashboard: 2 policies (1 own, 1 sub-agent), follow-ups counted', dash.json.data?.policies?.total === 2 && dash.json.data.policies.mine === 1 && dash.json.data.followUps.upcoming >= 2, JSON.stringify(dash.json.data));
  check('the dashboard is for agents only', (await call('GET', '/v1/app/agents/me/dashboard', { token: owner1 })).status === 403);

  // ---- removed status actions; claims untouched ----
  check('Mark Cancelled is refused (400)', (await call('POST', `/v1/app/policies/${p3}/status`, { token: owner1, body: { status: 'Cancelled' } })).status === 400);
  check('Mark Lapsed is refused (400)', (await call('POST', `/v1/app/policies/${p3}/status`, { token: owner1, body: { status: 'Lapsed' } })).status === 400);
  check('the policy stays Active', (await call('GET', `/v1/app/policies/${p3}`, { token: owner1 })).json.data?.status === 'Active');
  const claim = await call('POST', '/v1/app/claims', { token: owner1, body: { policyId: p3, incidentDate: inFuture(-2), description: 'Hospitalisation', claimedAmountPaise: 1_000_000 } });
  check('the claims module still works', claim.status === 201 && (await call('GET', '/v1/app/claims', { token: owner1 })).status === 200, JSON.stringify(claim.json));

  // ---- family groups over HTTP ----
  const sug = await call('POST', '/v1/app/family-groups/suggestions', { token: owner1, body: { people: [{ name: 'Harshit Kapadia', role: 'policyholder' }], mobile: 'XXXXXX3210' } });
  check('no family yet: no suggestion', sug.status === 200 && sug.json.data.length === 0);
  const fam = await call('POST', '/v1/app/family-groups', { token: owner1, body: { name: "Kapadia's Family", members: [{ name: 'Rajesh Kapadia', relationship: 'Self', customerId: customer.json.data._id }, { name: 'Harshit Kapadia', relationship: 'Son', customerId: son.json.data._id }], policyIds: [p1, p2, p3] } });
  check('family created with three policies of two policyholders and two insurers', fam.status === 201 && fam.json.data?.policies?.length === 3, JSON.stringify(fam.json));
  check("the company's family is not visible to the sub-agent (404)", (await call('GET', `/v1/app/family-groups/${fam.json.data?._id}`, { token: subTok })).status === 404);
  const sug2 = await call('POST', '/v1/app/family-groups/suggestions', { token: owner1, body: { mobile: '98765 43210' } });
  check('same mobile -> High confidence suggestion', sug2.json.data?.[0]?.confidence === 'High');
  const masked = await call('POST', '/v1/app/family-groups/suggestions', { token: owner1, body: { mobile: 'XXXXXX3210' } });
  check('masked mobile -> only Low confidence', masked.json.data?.[0]?.confidence === 'Low');
  const other = await call('POST', '/v1/app/family-groups/suggestions', { token: owner2, body: { mobile: '9876543210' } });
  check("another company never gets this company's family", other.status === 200 && other.json.data.length === 0);
  const summary = await call('GET', '/v1/app/family-groups/summary', { token: owner1 });
  check('family summary counts linked policies', summary.json.data?.families === 1 && summary.json.data.linkedPolicies === 3, JSON.stringify(summary.json.data));
  const csv = await call('GET', '/v1/app/family-groups/export', { token: owner1, raw: true });
  check('family export downloads', csv.status === 200 && csv.text.includes("Kapadia's Family"));
  const holder = await call('GET', `/v1/app/policies/${p2}`, { token: owner1 });
  check('linking keeps the insured persons', holder.json.data?.insuredPersons?.length === 2);

  // ---- deactivation ----
  const off = await call('POST', `/v1/app/agents/${subId}/status`, { token: owner1, body: { status: 'inactive' } });
  check('owner deactivates the sub-agent', off.json.data?.status === 'inactive');
  check("the sub-agent's token is refused at once", (await call('GET', '/v1/app/policies', { token: subTok })).json.code === 'NOT_A_MEMBER');
  check("Company Two can't see Company One's agent", (await call('GET', `/v1/app/agents/${mainId}`, { token: owner2 })).status === 404);
} catch (error) {
  failures++;
  console.error(error);
} finally {
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll sub-agent checks passed');
  if (process.platform === 'win32') {
    try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  } else {
    server.kill('SIGTERM');
  }
  await rs.stop({ doCleanup: true, force: true }).catch(() => undefined);
  process.exit(failures ? 1 : 0);
}
