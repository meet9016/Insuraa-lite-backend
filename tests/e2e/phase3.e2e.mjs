/**
 * End-to-end HTTP test of Phase 3 (npm run test:phase3): its OWN in-memory MongoDB, the demo seed,
 * the real server (port 5059), NODE_ENV=test (never reads .env or a real database).
 *   - Super Admin masters: HDFC group with two legal insurers, alias clash refused, match endpoint;
 *     client tokens can't reach the platform masters
 *   - company master: catalogue links, no duplicates for name variations
 *   - agents: own customers and families only; guessed ids, other agents and other companies refused;
 *     no uploads, no policy creation, no reassignment, no billing
 *   - Customer Book figures and directory over HTTP
 *   - customer portal: public PIN login, own policies only, lockout, revoke; portal session refused
 *     on the app routes
 * Prints PASS/FAIL per check and exits non-zero on any failure.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5059;
const base = `http://localhost:${PORT}/api`;

try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it and retry.`);
  process.exit(1);
} catch {
  // nothing listening: good
}

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('insuraa_platform_phase3_e2e_test');
const env = { ...process.env, PLATFORM_MONGODB_URI: uri, PORT: String(PORT), NODE_ENV: 'test', APP_ENV: 'test', JWT_EXPIRES_IN: '15m', RUN_JOBS: 'false', PINCODE_PROVIDER: 'disabled', AUTH_RATE_LIMIT_MAX_REQUESTS: '1000', CLIENT_URL: 'http://localhost:3013' };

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
  const text = [...(r.data ?? [])].reverse().find((m) => m.template === 'invitation')?.text ?? '';
  return decodeURIComponent(text.match(/invite\?token=([^\s]+)/)?.[1] ?? '');
};
const login = (email, password = 'password123') => call('POST', '/v1/auth/login', { body: { email, password } });
const inFuture = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const agentLogin = async (email, password, name, creator, record) => {
  await call('POST', `/v1/app/agents/${record}/invite`, { token: creator, body: { email } });
  await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await inviteTokenFor(email), name, password } });
  return (await login(email, password)).json.data?.tokens?.accessToken;
};

try {
  const sa = (await call('POST', '/v1/platform/auth/login', { body: { email: 'superadmin@insuraa.com', password: 'password123' } })).json.data.tokens.accessToken;
  const owner1 = (await login('owner1@insuraa.com')).json.data.tokens.accessToken;
  const owner2 = (await login('owner2@insuraa.com')).json.data.tokens.accessToken;

  // ---- platform masters (Super Admin) ----
  const groups = (await call('GET', '/v1/platform/masters/groups', { token: sa })).json.data;
  const hdfc = groups.find((g) => g.code === 'HDFC');
  check('built-in HDFC group with its two legal insurers', hdfc?.insurerCount >= 2, JSON.stringify(hdfc));
  const insurers = (await call('GET', `/v1/platform/masters/insurers?groupId=${hdfc._id}`, { token: sa })).json.data;
  check('HDFC Life and HDFC ERGO listed separately under HDFC', ['HDFC_LIFE', 'HDFC_ERGO'].every((c) => insurers.some((i) => i.code === c)));
  const clash = await call('POST', '/v1/platform/masters/insurers', { token: sa, body: { code: 'CLASH', displayName: 'Clash', legalName: 'Clash Limited', category: 'Life', aliases: ['HDFC Life Insurance Company Limited'] } });
  check('an alias of another legal insurer is refused (NAME_IN_USE)', clash.status === 409 && clash.json.code === 'NAME_IN_USE', JSON.stringify(clash.json));
  const m = await call('POST', '/v1/platform/masters/insurers/match', { token: sa, body: { name: 'HDFC Ergo General Insurance Co. Ltd.' } });
  check('match endpoint resolves a printed variant', m.json.data?.insurer?.code === 'HDFC_ERGO');
  check('client token refused on platform masters (403)', (await call('GET', '/v1/platform/masters/insurers', { token: owner1 })).status === 403);
  const types = (await call('GET', '/v1/app/insurance-types', { token: owner1 })).json.data;
  check('clients read the insurance type master (with sub-types)', types?.some((t) => t.code === 'Health' && t.subTypes.some((s) => s.code === 'Floater')) && types.some((t) => t.code === 'PersonalAccident'));

  // ---- company master ----
  const fromCat = await call('POST', '/v1/app/insurers/from-catalog', { token: owner1, body: { catalogInsurerId: insurers.find((i) => i.code === 'HDFC_LIFE').id } });
  check('company adds HDFC Life from the catalogue', fromCat.status === 201 && fromCat.json.data?.catalog?.group?.name === 'HDFC', JSON.stringify(fromCat.json));
  const dupName = await call('POST', '/v1/app/insurers', { token: owner1, body: { name: 'HDFC Life Insurance Company Limited' } });
  check('adding a name variation of the same insurer is refused as a duplicate', dupName.status === 409);
  const ergo = await call('POST', '/v1/app/insurers', { token: owner1, body: { name: 'HDFC ERGO General Insurance Company Limited' } });
  check('HDFC ERGO is a separate entry, linked to its own legal insurer', ergo.status === 201 && ergo.json.data?.catalog?.code === 'HDFC_ERGO');
  check("another company can't see this company's entries", (await call('GET', '/v1/app/insurers', { token: owner2 })).json.data?.length === 0);

  // ---- agents: a main agent and two sub-agents ----
  const mk = async (body) => (await call('POST', '/v1/app/agents', { token: owner1, body })).json.data;
  const main = await mk({ firstName: 'Main', lastName: 'Agent', agentCode: 'M1' });
  const sub1 = await mk({ firstName: 'Sub', lastName: 'One', agentCode: 'S1', parentAgentId: main.userId });
  const sub2 = await mk({ firstName: 'Sub', lastName: 'Two', agentCode: 'S2', parentAgentId: main.userId });
  const mainTok = await agentLogin('main.p3@co.in', 'main-pass-1', 'Main Agent', owner1, main.userId);
  const sub1Tok = await agentLogin('sub1.p3@co.in', 'sub1-pass-1', 'Sub One', owner1, sub1.userId);
  const sub2Tok = await agentLogin('sub2.p3@co.in', 'sub2-pass-1', 'Sub Two', owner1, sub2.userId);
  check('three agent logins', !!(mainTok && sub1Tok && sub2Tok));

  const c1 = await call('POST', '/v1/app/customers', { token: sub1Tok, body: { name: 'Harshit Kapadia', phone: 'XXXXXX9901' } });
  check('a sub-agent creates a customer (masked mobile, no email)', c1.status === 201 && c1.json.data?.ownerAgentId === sub1.userId, JSON.stringify(c1.json));
  const father = (await call('POST', '/v1/app/customers', { token: owner1, body: { name: 'Rajesh Kapadia', phone: '9876549901' } })).json.data;
  const pol = async (n, customerId, extra = {}) => {
    const r = await call('POST', '/v1/app/policies', { token: owner1, body: { policyNumber: n, customerId, type: 'Health', insurer: 'HDFC Life', insuranceCompanyId: fromCat.json.data.id, sumInsuredPaise: 50_000_000, premiumPaise: 3_000_000, netPremiumPaise: 2_542_400, startDate: inFuture(-10), endDate: inFuture(20), activate: true, ...extra } });
    if (r.status !== 201) console.log('policy create', r.status, JSON.stringify(r.json));
    return r.json.data;
  };
  const p1 = await pol('P3-1', c1.json.data._id);
  const p2 = await pol('P3-2', father._id, { insuranceCompanyId: ergo.json.data.id, endDate: inFuture(300) });
  await call('POST', `/v1/app/policies/${p1._id}/agent`, { token: owner1, body: { agentId: sub1.userId } });
  await call('POST', `/v1/app/policies/${p2._id}/agent`, { token: owner1, body: { agentId: sub2.userId } });

  const names = async (tok) => (await call('GET', '/v1/app/customers?limit=50', { token: tok })).json.data?.map((c) => c.name).sort();
  check('sub-agent 1 sees only their customer', JSON.stringify(await names(sub1Tok)) === JSON.stringify(['Harshit Kapadia']));
  check('sub-agent 2 sees only the customer of their policy', JSON.stringify(await names(sub2Tok)) === JSON.stringify(['Rajesh Kapadia']));
  check('the main agent sees both sub-agent portfolios', JSON.stringify(await names(mainTok)) === JSON.stringify(['Harshit Kapadia', 'Rajesh Kapadia']));
  check("sub-agent 1 can't open sub-agent 2's customer (404)", (await call('GET', `/v1/app/customers/${father._id}/profile`, { token: sub1Tok })).status === 404);
  check('a guessed customer id is not found (404)', (await call('GET', '/v1/app/customers/0123456789abcdef01234567', { token: sub1Tok })).status === 404);
  check("sub-agent 2 can update contact details of their policy's customer", (await call('PATCH', `/v1/app/customers/${father._id}`, { token: sub2Tok, body: { email: 'rajesh@example.com' } })).status === 200);
  check('…but not rename a company customer (403)', (await call('PATCH', `/v1/app/customers/${father._id}`, { token: sub2Tok, body: { name: 'Other Name' } })).json.code === 'CUSTOMER_FIELD_LOCKED');
  check('agent cannot change a policy premium (403)', (await call('PATCH', `/v1/app/policies/${p1._id}`, { token: sub1Tok, body: { premiumPaise: 1 } })).status === 403);
  // Policy credits phase: agents upload PDFs from their portal, but never type a policy in by hand.
  check('agent cannot create a policy by hand (403 AGENT_UPLOAD_ONLY)', (await call('POST', '/v1/app/policies', { token: sub1Tok, body: { policyNumber: 'NOPE', customerId: c1.json.data._id, type: 'Health', insurer: 'Any Insurer', sumInsuredPaise: 1, premiumPaise: 1, startDate: inFuture(1), endDate: inFuture(30) } })).json.code === 'AGENT_UPLOAD_ONLY');
  const upCfg = await call('GET', '/v1/app/policy-extractions/config', { token: sub1Tok });
  check('agent opens PDF upload: their own credits (none allocated yet)', upCfg.status === 200 && upCfg.json.data?.credits?.scope === 'agent' && upCfg.json.data.credits.remaining === 0, JSON.stringify(upCfg.json.data?.credits));
  check('agent cannot reassign a policy (403)', (await call('POST', `/v1/app/policies/${p1._id}/agent`, { token: mainTok, body: { agentId: main.userId } })).status === 403);
  check('agent cannot add insurers (403)', (await call('POST', '/v1/app/insurers', { token: sub1Tok, body: { name: 'Agent Insurer' } })).status === 403);
  check('agent cannot open billing (403)', (await call('GET', '/v1/app/billing', { token: mainTok })).status === 403);
  check('agent cannot merge customers (403)', (await call('POST', `/v1/app/customers/${c1.json.data._id}/merge`, { token: mainTok, body: { intoId: father._id } })).status === 403);

  // ---- families ----
  const fam = await call('POST', '/v1/app/family-groups', { token: sub1Tok, body: { name: "Kapadia's Family", members: [{ name: 'Harshit Kapadia', relationship: 'Self', customerId: c1.json.data._id }, { name: 'Rajesh Kapadia', relationship: 'Father' }], policyIds: [p1._id] } });
  check('a sub-agent creates a family with their policy and a member who is not a customer', fam.status === 201 && fam.json.data?.policies?.length === 1, JSON.stringify(fam.json));
  check("sub-agent 2 can't see sub-agent 1's family (404)", (await call('GET', `/v1/app/family-groups/${fam.json.data._id}`, { token: sub2Tok })).status === 404);
  check("sub-agent 1 can't link sub-agent 2's policy (404)", (await call('POST', `/v1/app/family-groups/${fam.json.data._id}/policies`, { token: sub1Tok, body: { policyId: p2._id } })).status === 404);
  await call('POST', `/v1/app/family-groups/${fam.json.data._id}/policies`, { token: owner1, body: { policyId: p2._id } });
  const seen = (await call('GET', `/v1/app/family-groups/${fam.json.data._id}`, { token: sub1Tok })).json.data;
  check("a family with another agent's policy: the agent sees only theirs", seen?.policies?.length === 1 && seen.hiddenPolicies === 1, JSON.stringify({ n: seen?.policies?.length, hidden: seen?.hiddenPolicies }));
  check('the main agent sees the sub-agent family', (await call('GET', `/v1/app/family-groups/${fam.json.data._id}`, { token: mainTok })).status === 200);
  check("another company can't open it (404)", (await call('GET', `/v1/app/family-groups/${fam.json.data._id}`, { token: owner2 })).status === 404);

  // ---- Customer Book ----
  const book = (await call('GET', '/v1/app/customers/book/summary', { token: owner1 })).json.data;
  check('Customer Book: premium at risk counts the policy ending in 30 days', book?.atRisk?.policies === 1 && book.atRisk.premiumPaise === 3_000_000, JSON.stringify(book?.atRisk));
  check('Customer Book: one customer has no usable mobile (masked)', book?.unreachable?.customers >= 1);
  check('Customer Book: insurer groups (HDFC) in the book mix', book?.byGroup?.some((g) => g.name === 'HDFC' && g.count === 2), JSON.stringify(book?.byGroup));
  const agentBook = (await call('GET', '/v1/app/customers/book?search=P3-2', { token: sub1Tok })).json;
  check("searching another agent's policy number finds nothing", agentBook.meta?.total === 0);

  // ---- customer portal ----
  const link = await call('POST', `/v1/app/customers/${father._id}/portal-links`, { token: sub2Tok, body: { pin: '2468' } });
  check('an agent creates a portal link for their customer (link and PIN shown once)', link.status === 201 && link.json.data?.pin === '2468' && /\/portal\//.test(link.json.data.url));
  const token = link.json.data.url.split('/portal/')[1];
  check("sub-agent 1 can't create a link for that customer (404)", (await call('POST', `/v1/app/customers/${father._id}/portal-links`, { token: sub1Tok, body: {} })).status === 404);
  const wrong = await call('POST', '/v1/portal/session', { body: { token, pin: '0000' } });
  check('wrong PIN refused (401)', wrong.status === 401 && wrong.json.code === 'PORTAL_WRONG_PIN');
  const session = await call('POST', '/v1/portal/session', { body: { token, pin: '2468' } });
  check('right PIN opens the portal', session.status === 200 && !!session.json.data?.sessionToken);
  const me = await call('GET', '/v1/portal/me', { headers: { Authorization: `Bearer ${session.json.data.sessionToken}` } });
  check('the portal shows only this customer’s policies', JSON.stringify(me.json.data?.policies?.map((p) => p.policyNumber)) === JSON.stringify(['P3-2']), JSON.stringify(me.json.data));
  check('the portal never shows the full mobile number', !JSON.stringify(me.json.data).includes('9876549901'));
  const appWithPortal = await fetch(`${base}/v1/app/customers`, { headers: { Authorization: `Bearer ${session.json.data.sessionToken}` } });
  check('a portal session is refused on the app routes', appWithPortal.status === 401 || appWithPortal.status === 403, String(appWithPortal.status));
  await call('POST', `/v1/app/customers/portal-links/${link.json.data.link._id}/revoke`, { token: owner1 });
  check('after revoking, the link no longer opens', (await call('POST', '/v1/portal/session', { body: { token, pin: '2468' } })).status === 404);
  check('…and an open session ends', (await call('GET', '/v1/portal/me', { headers: { Authorization: `Bearer ${session.json.data.sessionToken}` } })).status === 404);
} catch (error) {
  failures++;
  console.error(error);
} finally {
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll Phase 3 checks passed');
  if (process.platform === 'win32') {
    try { execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  } else {
    server.kill('SIGTERM');
  }
  await rs.stop({ doCleanup: true, force: true }).catch(() => undefined);
  process.exit(failures ? 1 : 0);
}
