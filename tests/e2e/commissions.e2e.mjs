/**
 * End-to-end HTTP test of the commission module (npm run test:commissions): the agency and agent
 * ledgers, policy-wise / lump-sum / partial / unallocated payments, reconciliation, approval,
 * adjustments, reversals, audit, permissions, tenant isolation, exports and older records.
 *
 * Its OWN in-memory MongoDB, the demo seed, the real server (port 5064), NODE_ENV=test (never reads
 * .env or a real database). Prints PASS/FAIL per check and exits non-zero on any failure.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 5064;
const base = `http://localhost:${PORT}/api`;

try {
  await fetch(`${base}/health`);
  console.error(`Port ${PORT} is already in use. Stop the process listening on it and retry.`);
  process.exit(1);
} catch {
  // nothing listening: good
}

const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
const uri = rs.getUri('insuraa_platform_commissions_e2e_test');
const env = { ...process.env, PLATFORM_MONGODB_URI: uri, PORT: String(PORT), NODE_ENV: 'test', APP_ENV: 'test', JWT_EXPIRES_IN: '15m', RUN_JOBS: 'false', PINCODE_PROVIDER: 'disabled', AUTH_RATE_LIMIT_MAX_REQUESTS: '1000', RATE_LIMIT_MAX_REQUESTS: '100000' };
await new Promise((resolve, reject) => {
  const seed = spawn('npx', ['tsx', 'src/scripts/seed.ts'], { cwd: backend, env, shell: true, stdio: 'ignore' });
  seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`seed exited with ${code}`))));
});
const server = spawn('npx', ['tsx', 'src/server.ts'], { cwd: backend, env, shell: true });
server.stdout.on('data', () => {});
server.stderr.on('data', (d) => { if (process.env.E2E_DEBUG) process.stderr.write(d); });
for (let i = 0; i < 240; i++) {
  try { await fetch(`${base}/health`); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
}

let failures = 0;
let passes = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 400)}`);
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
  if (raw) return { status: res.status, text: await res.text() };
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const login = async (email, password = 'password123') => (await call('POST', '/v1/auth/login', { body: { email, password } })).json.data;
const inviteTokenFor = async (to) => {
  const r = await fetch(`${base}/dev/outbox?to=${encodeURIComponent(to)}`).then((x) => x.json());
  const text = r.data?.find((m) => m.template === 'invitation')?.text ?? '';
  return decodeURIComponent(text.match(/invite\?token=([^\s]+)/)?.[1] ?? '');
};
const join = async (owner, email, role, permissions) => {
  await call('POST', '/v1/app/team/invitations', { token: owner, body: { email, role, ...(permissions ? { permissions } : {}) } });
  await call('POST', '/v1/auth/invitations/accept', { body: { mode: 'new', token: await inviteTokenFor(email), name: email.split('@')[0], password: 'test-pass-123' } });
  const s = await login(email, 'test-pass-123');
  return { token: s.tokens.accessToken, id: s.user._id ?? s.user.id };
};
const rs2 = (n) => n * 100;
const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const inFuture = (d) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
let keySeq = 0;
const key = () => `e2e-key-${Date.now().toString(36)}-${++keySeq}`;

try {
  const owner = (await login('owner1@insuraa.com')).tokens.accessToken;
  const other = (await login('owner2@insuraa.com')).tokens.accessToken;
  const db = await new MongoClient(uri).connect();
  await db.db().collection('tenants').updateMany({}, { $set: { 'limits.maxUsers': null, 'limits.maxCustomers': null, 'entitlements.policies.limit': null, 'entitlements.policies.assigned': null } });

  const customer = (await call('POST', '/v1/app/customers', { token: owner, body: { name: 'Ledger Customer', phone: '9876512300' } })).json.data._id;
  const star = (await call('POST', '/v1/app/insurers', { token: owner, body: { name: 'E2E Star Insurance' } })).json.data.id;
  const care = (await call('POST', '/v1/app/insurers', { token: owner, body: { name: 'E2E Care Insurance' } })).json.data.id;
  const rahul = await join(owner, 'rahul.agent@co.in', 'agent');
  const priya = await join(owner, 'priya.agent@co.in', 'agent');
  let seq = 0;
  const makePolicy = async (insuranceCompanyId = star, agentId = null) => {
    const r = await call('POST', '/v1/app/policies', { token: owner, body: { policyNumber: `CM-${++seq}`, customerId: customer, type: 'Health', insuranceCompanyId, sumInsuredPaise: 50_000_000, premiumPaise: 12_000_000, netPremiumPaise: 10_000_000, startDate: inFuture(-30), endDate: inFuture(330), activate: true } });
    if (r.status !== 201) throw new Error(`policy: ${JSON.stringify(r.json)}`);
    if (agentId) await call('POST', `/v1/app/policies/${r.json.data._id}/agent`, { token: owner, body: { agentId } });
    return r.json.data._id;
  };
  /** A commission of `gross` rupees on a new policy; approved unless told otherwise. */
  const commission = async ({ gross, insurer = star, agent = null, share, tds = 0, approve = true }) => {
    const policyId = await makePolicy(insurer, agent);
    const c = await call('POST', '/v1/app/commissions', { token: owner, body: { policyId, premiumBasis: 'Net', calculation: 'Fixed', fixedPaise: rs2(gross), tdsPercent: tds, ...(share ? { agentShare: share } : {}) } });
    if (c.status !== 201) throw new Error(`commission: ${JSON.stringify(c.json)}`);
    if (approve) await call('POST', `/v1/app/commissions/${c.json.data._id}/status`, { token: owner, body: { status: 'Approved' } });
    return c.json.data._id;
  };
  const getC = async (id, token = owner) => (await call('GET', `/v1/app/commissions/${id}`, { token })).json.data;
  const pay = (direction, party, amount, allocations, over = {}) => call('POST', '/v1/app/commissions/payments', { token: owner, body: { direction, ...(direction === 'incoming' ? { insuranceCompanyId: party } : { agentId: party }), amountPaise: rs2(amount), paymentDate: today, mode: 'NEFT', idempotencyKey: key(), ...(allocations ? { allocations: allocations.map(([commissionId, a]) => ({ commissionId, amountPaise: rs2(a) })) } : {}), ...over } });
  const allocate = (paymentId, items, idempotencyKey = key(), token = owner) => call('POST', `/v1/app/commissions/payments/${paymentId}/allocate`, { token, body: { allocations: items.map(([commissionId, a]) => ({ commissionId, amountPaise: rs2(a) })), idempotencyKey } });
  const agencyOf = async (id) => (await getC(id)).ledger.agency;
  const agentOf = async (id) => (await getC(id)).ledger.agent;

  // ---- A: no agent ----
  const a = await commission({ gross: 3000 });
  let c = await getC(a);
  check('A: no agent -> the commission belongs entirely to the agency', c.ledger.distribution === 'agency' && c.ledger.agent === null && c.ledger.retainedPaise === rs2(3000), c.ledger);
  const noAgentShare = await call('POST', '/v1/app/commissions', { token: owner, body: { policyId: await makePolicy(), premiumBasis: 'Net', calculation: 'Fixed', fixedPaise: 100, tdsPercent: 0, agentShare: { type: 'Fixed', fixedPaise: 50 } } });
  check('A: an agent share is refused on a policy with no agent', noAgentShare.status === 400 && noAgentShare.json.code === 'NO_AGENT', noAgentShare.json);

  // ---- B: agent credited, no commission share ----
  const b = await commission({ gross: 4000, agent: rahul.id, share: { type: 'None' } });
  c = await getC(b);
  check('B: agent on the policy, nothing payable to them', String(c.agentId) === String(rahul.id) && c.ledger.distribution === 'agency' && c.ledger.agent === null);
  check('B: the agent does not see a commission the agency keeps', (await call('GET', `/v1/app/commissions/${b}`, { token: rahul.token })).status === 404);

  // ---- C: shared ----
  const shared = await commission({ gross: 6000, agent: rahul.id, share: { type: 'Fixed', fixedPaise: rs2(2500) } });
  c = await getC(shared);
  check('C: 6,000 = 3,500 agency + 2,500 agent', c.commissionPaise === rs2(6000) && c.ledger.retainedPaise === rs2(3500) && c.ledger.agent.payablePaise === rs2(2500), c.ledger);
  const percentShare = await commission({ gross: 10000, agent: priya.id, share: { type: 'Percentage', percent: 30 } });
  check('C: a percentage share is taken from the commission', (await agentOf(percentShare)).payablePaise === rs2(3000));
  const tooHigh = await call('POST', '/v1/app/commissions', { token: owner, body: { policyId: await makePolicy(star, rahul.id), premiumBasis: 'Net', calculation: 'Fixed', fixedPaise: rs2(100), tdsPercent: 0, agentShare: { type: 'Fixed', fixedPaise: rs2(101) } } });
  check('C: a share above the commission is refused', tooHigh.status === 400 && tooHigh.json.code === 'SHARE_TOO_HIGH', tooHigh.json);
  const override = await call('POST', '/v1/app/commissions', { token: owner, body: { policyId: await makePolicy(), premiumBasis: 'Net', calculation: 'Override', fixedPaise: rs2(100), tdsPercent: 0 } });
  check('A custom override needs a note', override.status === 400 && override.json.code === 'OVERRIDE_REASON_REQUIRED', override.json);
  const rahulView = await getC(shared, rahul.token);
  check('C: the agent sees only their share, never the agency figures', rahulView.commissionPaise === rs2(2500) && rahulView.payoutPaise === rs2(2500) && rahulView.ledger.agency === null && rahulView.ledger.retainedPaise === null && rahulView.rateBp === null && !('agencyReceivedPaise' in rahulView), rahulView.ledger);

  // ---- D: policy-wise receipt; receiving never pays the agent ----
  const d = await pay('incoming', star, 6000, [[shared, 6000]]);
  check('D: policy-wise receipt recorded', d.status === 201 && d.json.data.paymentStatus === 'Fully Allocated', d.json);
  check('D: the policy is settled from the insurer', (await agencyOf(shared)).status === 'Settled');
  const agentAfter = await agentOf(shared);
  check('C/D: receiving from the insurer does not mark the agent paid', agentAfter.paidPaise === 0 && agentAfter.status === 'Payable', agentAfter);

  // ---- E: lump sum ----
  const e1 = await commission({ gross: 3000, insurer: care });
  const e2 = await commission({ gross: 3000, insurer: care });
  const lump = await pay('incoming', care, 5000, [[e1, 3000], [e2, 2000]]);
  const [ea, eb] = [await agencyOf(e1), await agencyOf(e2)];
  check('E: lump sum: A settled, B partial, 1,000 outstanding', lump.status === 201 && ea.status === 'Settled' && eb.status === 'Partially Settled' && eb.outstandingPaise === rs2(1000), { ea, eb });

  // ---- F: several payments on one policy ----
  const f = await commission({ gross: 10000 });
  await pay('incoming', star, 4000, [[f, 4000]]);
  const f1 = await agencyOf(f);
  await pay('incoming', star, 3000, [[f, 3000]]);
  await pay('incoming', star, 3000, [[f, 3000]]);
  const fDone = await getC(f);
  check('F: three partial payments accumulate and settle', f1.status === 'Partially Settled' && fDone.ledger.agency.receivedPaise === rs2(10000) && fDone.ledger.agency.status === 'Settled', fDone.ledger);
  check('F: every transaction is kept', fDone.allocations.filter((x) => x.state === 'Active').length === 3);

  // ---- G: unallocated, later allocated ----
  const g = await commission({ gross: 2000 });
  const un = await pay('incoming', star, 2500);
  check('G: saved unallocated; no policy settles', un.status === 201 && un.json.data.paymentStatus === 'Unallocated' && (await agencyOf(g)).receivedPaise === 0, un.json);
  const unId = un.json.data._id;
  check('G: visible in the payments list', (await call('GET', '/v1/app/commissions/payments?direction=incoming&paymentStatus=Unallocated', { token: owner })).json.data.some((p) => p._id === unId));
  const later = await allocate(unId, [[g, 2000]]);
  check('G: allocated later; the excess stays visible', later.status === 200 && later.json.data.paymentStatus === 'Partially Allocated' && later.json.data.unallocatedPaise === rs2(500) && (await agencyOf(g)).status === 'Settled', later.json);

  // ---- H / I: agent payouts ----
  const h = await pay('outgoing', rahul.id, 1000, [[shared, 1000]]);
  const h1 = await agentOf(shared);
  check('H: policy-wise payout, partly paid', h.status === 201 && h1.status === 'Partially Paid' && h1.outstandingPaise === rs2(1500), h1);
  await pay('outgoing', rahul.id, 1500, [[shared, 1500]]);
  check('H: a second payout completes it', (await agentOf(shared)).status === 'Paid');
  const iA = await commission({ gross: 2000, agent: rahul.id, share: { type: 'Fixed', fixedPaise: rs2(1000) } });
  const iB = await commission({ gross: 4000, agent: rahul.id, share: { type: 'Fixed', fixedPaise: rs2(2000) } });
  const iC = await commission({ gross: 3000, agent: rahul.id, share: { type: 'Fixed', fixedPaise: rs2(1500) } });
  const lumpOut = await pay('outgoing', rahul.id, 2500, [[iA, 1000], [iB, 1000], [iC, 500]]);
  const [ia, ib, ic] = [await agentOf(iA), await agentOf(iB), await agentOf(iC)];
  check('I: lump-sum payout: 1,000 / 1,000 / 500, remaining 2,000', lumpOut.status === 201 && ia.status === 'Paid' && ib.outstandingPaise === rs2(1000) && ic.outstandingPaise === rs2(1000), { ia, ib, ic });
  check('I: the same agent can be paid again', (await pay('outgoing', rahul.id, 1000, [[iB, 1000]])).status === 201 && (await agentOf(iB)).status === 'Paid');
  check('I: a payout never moves the agency balance', (await agencyOf(iB)).receivedPaise === 0);

  // ---- validation ----
  const wrongAgent = await pay('outgoing', priya.id, 100, [[iC, 100]]);
  check('Agent ownership: another agent’s commission refused', wrongAgent.status === 400 && wrongAgent.json.code === 'WRONG_AGENT', wrongAgent.json);
  const wrongInsurer = await pay('incoming', care, 100, [[f, 100]]);
  check('Insurer: another insurer’s policy refused', wrongInsurer.status === 400 && wrongInsurer.json.code === 'WRONG_INSURER', wrongInsurer.json);
  const noShare = await pay('outgoing', rahul.id, 100, [[b, 100]]);
  check('A payout to a record with no agent share refused', noShare.status === 400, noShare.json);
  const foreignPolicy = await pay('incoming', star, 100, [[new ObjectId().toString(), 100]]);
  check('Policy: an unknown commission refused', foreignPolicy.status === 400 && foreignPolicy.json.code === 'COMMISSION_NOT_FOUND', foreignPolicy.json);
  const before = (await call('GET', '/v1/app/commissions/payments?direction=outgoing&limit=100', { token: owner })).json.meta.total;
  check('A refused payment leaves nothing behind (rolled back)', before === (await call('GET', '/v1/app/commissions/payments?direction=outgoing&limit=100', { token: owner })).json.meta.total && !(await call('GET', '/v1/app/commissions/payments?direction=outgoing&limit=100', { token: owner })).json.data.some((p) => String(p.agentId) === String(priya.id)));
  const ov = await commission({ gross: 1000 });
  const overBalance = await pay('incoming', star, 5000, [[ov, 1500]]);
  check('Over-allocation above the policy balance refused', overBalance.status === 400 && overBalance.json.code === 'OVER_ALLOCATED', overBalance.json);
  const small = (await pay('incoming', star, 100)).json.data._id;
  const overPay = await allocate(small, [[ov, 200]]);
  check('Over-allocation above the payment refused', overPay.status === 400 && overPay.json.code === 'OVER_PAYMENT', overPay.json);
  check('Duplicate policy within one allocation refused', (await allocate(small, [[ov, 10], [ov, 10]])).json.code === 'DUPLICATE_ALLOCATION');
  for (const [label, over] of [['zero', { amountPaise: 0 }], ['negative', { amountPaise: -100 }], ['fractional', { amountPaise: 10.5 }], ['future date', { paymentDate: inFuture(3) }], ['bad mode', { mode: 'Barter' }]]) {
    check(`Payment amount/date validation: ${label}`, (await pay('incoming', star, 100, null, over)).status === 400);
  }
  check('A receipt needs an insurer', (await call('POST', '/v1/app/commissions/payments', { token: owner, body: { direction: 'incoming', amountPaise: 100, paymentDate: today, mode: 'UPI', idempotencyKey: key() } })).status === 400);

  // ---- idempotency ----
  const repeatKey = key();
  const body = { direction: 'incoming', insuranceCompanyId: star, amountPaise: rs2(500), paymentDate: today, mode: 'UPI', idempotencyKey: repeatKey, allocations: [{ commissionId: ov, amountPaise: rs2(500) }] };
  const [p1, p2, p3] = await Promise.all([1, 2, 3].map(() => call('POST', '/v1/app/commissions/payments', { token: owner, body })));
  check('Repeated payment request: one payment, one allocation', [p1, p2, p3].every((x) => x.status === 201) && new Set([p1, p2, p3].map((x) => x.json.data._id)).size === 1 && (await agencyOf(ov)).receivedPaise === rs2(500), [p1.status, p2.status, p3.status]);
  const dup = await commission({ gross: 1000 });
  const dupPay = (await pay('incoming', star, 1000)).json.data._id;
  const dupKey = key();
  await Promise.all([allocate(dupPay, [[dup, 400]], dupKey), allocate(dupPay, [[dup, 400]], dupKey)]);
  await allocate(dupPay, [[dup, 400]], dupKey);
  check('Repeated allocation request applies once', (await agencyOf(dup)).receivedPaise === rs2(400), await agencyOf(dup));
  const race = await commission({ gross: 1000 });
  const raceA = (await pay('incoming', star, 1000)).json.data._id;
  const raceB = (await pay('incoming', star, 1000)).json.data._id;
  const raced = await Promise.all([allocate(raceA, [[race, 800]]), allocate(raceB, [[race, 800]])]);
  check('Two payments racing for one balance never over-settle', (await agencyOf(race)).receivedPaise <= rs2(1000) && raced.filter((r) => r.status === 200).length === 1, raced.map((r) => r.json.code ?? r.status));

  // ---- approval and eligibility ----
  const pending = await commission({ gross: 1000, approve: false });
  const notApproved = await pay('incoming', star, 100, [[pending, 100]]);
  check('A Pending commission cannot be settled', notApproved.status === 400 && notApproved.json.code === 'COMMISSION_NOT_APPROVED', notApproved.json);
  const eligible = (await call('GET', `/v1/app/commissions/payments/eligible?direction=incoming&insuranceCompanyId=${star}`, { token: owner })).json.data;
  check('Allocation list shows only approved commissions with a balance', !eligible.some((x) => x.commissionId === pending || x.commissionId === g) && eligible.every((x) => x.remainingPaise > 0));
  const payoutList = (await call('GET', `/v1/app/commissions/payments/eligible?direction=outgoing&agentId=${rahul.id}`, { token: owner })).json.data;
  check('Payout list shows only that agent’s payable commissions', payoutList.every((x) => x.remainingPaise > 0) && !payoutList.some((x) => x.commissionId === percentShare));
  const sendBack = await call('POST', `/v1/app/commissions/${f}/status`, { token: owner, body: { status: 'Pending' } });
  check('Approval: a commission with money on it can’t be sent back', sendBack.status === 409 && sendBack.json.code === 'HAS_ALLOCATIONS', sendBack.json);
  const backOk = await commission({ gross: 500 });
  check('Approval: send back still works without money on it', (await call('POST', `/v1/app/commissions/${backOk}/status`, { token: owner, body: { status: 'Pending' } })).json.data?.status === 'Pending');
  const markPaid = await call('POST', `/v1/app/commissions/${shared}/status`, { token: owner, body: { status: 'Paid' } });
  check('"Mark paid" can’t bypass the payment ledger', markPaid.status === 400 && markPaid.json.code === 'USE_PAYMENTS', markPaid.json);
  const held = await commission({ gross: 700 });
  await call('POST', `/v1/app/commissions/${held}/hold`, { token: owner, body: { onHold: true, reason: 'Insurer query' } });
  const heldPay = await pay('incoming', star, 100, [[held, 100]]);
  check('On hold: no payment can be allocated', heldPay.status === 400 && heldPay.json.code === 'COMMISSION_ON_HOLD' && (await agencyOf(held)).status === 'On Hold', heldPay.json);
  await call('POST', `/v1/app/commissions/${held}/hold`, { token: owner, body: { onHold: false } });
  check('Released: it can be settled again', (await pay('incoming', star, 100, [[held, 100]])).status === 201);

  // ---- cancellation ----
  check('Cancel refused while money is allocated', (await call('POST', `/v1/app/commissions/${held}/status`, { token: owner, body: { status: 'Cancelled' } })).json.code === 'HAS_ALLOCATIONS');
  const cancelMe = await commission({ gross: 900 });
  const cancelled = await call('POST', `/v1/app/commissions/${cancelMe}/status`, { token: owner, body: { status: 'Cancelled', reason: 'Policy void' } });
  check('Cancelled through approval flow', cancelled.json.data?.ledger.agency.status === 'Cancelled' && cancelled.json.data.ledger.agency.outstandingPaise === 0, cancelled.json);
  check('A cancelled commission can’t be settled', (await pay('incoming', star, 100, [[cancelMe, 100]])).json.code === 'COMMISSION_NOT_APPROVED');

  // ---- adjustment ----
  const adj = await commission({ gross: 1000, agent: priya.id, share: { type: 'Fixed', fixedPaise: rs2(400) } });
  await pay('incoming', star, 600, [[adj, 600]]);
  const below = await call('POST', `/v1/app/commissions/${adj}/adjust`, { token: owner, body: { agencyAdjustmentPaise: -rs2(500), reason: 'Wrong amount', idempotencyKey: key() } });
  check('Adjustment can’t go below what was received', below.status === 400 && below.json.code === 'BELOW_SETTLED', below.json);
  const adjKey = key();
  const up = await call('POST', `/v1/app/commissions/${adj}/adjust`, { token: owner, body: { agencyAdjustmentPaise: -rs2(100), agentAdjustmentPaise: rs2(50), reason: 'Insurer revised', idempotencyKey: adjKey } });
  await call('POST', `/v1/app/commissions/${adj}/adjust`, { token: owner, body: { agencyAdjustmentPaise: -rs2(100), agentAdjustmentPaise: rs2(50), reason: 'Insurer revised', idempotencyKey: adjKey } });
  c = await getC(adj);
  check('Adjustment applied once, original calculation kept', up.status === 200 && c.ledger.agency.expectedPaise === rs2(900) && c.ledger.agent.payablePaise === rs2(450) && c.commissionPaise === rs2(1000) && c.adjustments.length === 1 && c.adjustments[0].reason === 'Insurer revised', c.ledger);
  check('An adjustment needs a reason', (await call('POST', `/v1/app/commissions/${adj}/adjust`, { token: owner, body: { agencyAdjustmentPaise: 100, reason: '', idempotencyKey: key() } })).status === 400);

  // ---- reversal ----
  const rv = await commission({ gross: 1000 });
  const rvPay = (await pay('incoming', star, 1000, [[rv, 600]])).json.data;
  const allocId = rvPay.allocations[0]._id;
  const undone = await call('POST', `/v1/app/commissions/payments/${rvPay._id}/allocations/${allocId}/reverse`, { token: owner, body: { reason: 'Wrong policy' } });
  check('Allocation reversal restores both balances', undone.status === 200 && undone.json.data.allocatedPaise === 0 && undone.json.data.unallocatedPaise === rs2(1000) && (await agencyOf(rv)).receivedPaise === 0, undone.json);
  check('The reversed allocation stays in history', undone.json.data.allocations[0].state === 'Reversed' && undone.json.data.allocations[0].reversalReason === 'Wrong policy');
  check('A reversal can’t run twice', (await call('POST', `/v1/app/commissions/payments/${rvPay._id}/allocations/${allocId}/reverse`, { token: owner, body: { reason: 'Again' } })).status === 409);
  check('A reversal needs a reason', (await call('POST', `/v1/app/commissions/payments/${rvPay._id}/reverse`, { token: owner, body: { reason: '' } })).status === 400);
  await allocate(rvPay._id, [[rv, 300]]);
  const whole = await call('POST', `/v1/app/commissions/payments/${rvPay._id}/reverse`, { token: owner, body: { reason: 'Bounced cheque' } });
  check('Payment reversal undoes all allocations and stays on record', whole.json.data?.paymentStatus === 'Reversed' && whole.json.data.amountPaise === rs2(1000) && (await agencyOf(rv)).receivedPaise === 0, whole.json);
  check('A reversed payment can’t be allocated', (await allocate(rvPay._id, [[rv, 10]])).json.code === 'PAYMENT_REVERSED');
  const history = (await getC(rv)).history.map((h) => h.action);
  check('Commission history shows receipts and reversals', history.includes('receipt') && history.includes('receipt_reversed') && history.includes('status') && history.includes('created'), history);

  // ---- audit ----
  const audit = await db.db().collection('auditlogs').distinct('action', { 'metadata.tenantId': tidOf(owner) });
  for (const action of ['tenant.commission.created', 'tenant.commission.status.approved', 'tenant.commission.adjusted', 'tenant.commission.on_hold', 'tenant.commission_payment.recorded', 'tenant.commission_payment.allocated', 'tenant.commission_payment.allocation_reversed', 'tenant.commission_payment.reversed']) {
    check(`Audit log: ${action}`, audit.includes(action), audit.filter((x) => x.includes('commission')));
  }

  // ---- summary ----
  const s = (await call('GET', '/v1/app/commissions/summary', { token: owner })).json.data;
  const list = [];
  for (let page = 1; ; page++) {
    const r = await call('GET', `/v1/app/commissions?limit=100&page=${page}`, { token: owner });
    list.push(...r.json.data.commissions);
    if (page >= (r.json.meta.totalPages || 1)) break;
  }
  const live = list.filter((x) => x.status !== 'Cancelled');
  const sum = (f) => live.reduce((n, x) => n + f(x), 0);
  check('Summary equals the records (agency)', s.agency.expectedPaise === sum((x) => x.ledger.agency.status === 'Paid Earlier' ? 0 : x.ledger.agency.expectedPaise) && s.agency.receivedPaise === sum((x) => x.ledger.agency.receivedPaise), { s: s.agency });
  check('Summary equals the records (agent)', s.agent.payablePaise === sum((x) => x.ledger.agent?.payablePaise ?? 0) && s.agent.paidPaise === sum((x) => x.ledger.agent?.paidPaise ?? 0), s.agent);
  check('Summary shows unallocated money', s.unallocated.incoming.amountPaise > 0);
  const settledFilter = (await call('GET', '/v1/app/commissions?settlement=Settled&limit=100', { token: owner })).json.data.commissions;
  check('Settlement filter is calculated correctly', settledFilter.length > 0 && settledFilter.every((x) => x.ledger.agency.status === 'Settled'));
  const partial = (await call('GET', '/v1/app/commissions?settlement=Partially%20Settled&limit=100', { token: owner })).json.data.commissions;
  check('Partial filter is calculated correctly', partial.some((x) => x._id === e2) && partial.every((x) => x.ledger.agency.status === 'Partially Settled'));
  const byCustomer = (await call('GET', '/v1/app/commissions?customer=Ledger&limit=5', { token: owner })).json.data.commissions;
  check('Customer filter works', byCustomer.length > 0 && byCustomer.every((x) => x.customer === 'Ledger Customer'));
  const byAgent = (await call('GET', '/v1/app/commissions/by-agent', { token: owner })).json.data;
  const rahulRow = byAgent.find((r) => String(r.agent?._id) === String(rahul.id));
  const rahulRecords = live.filter((x) => String(x.agentId) === String(rahul.id) && x.ledger.agent);
  check('By agent: payable, paid and outstanding of the agent only', rahulRow.payablePaise === rahulRecords.reduce((n, x) => n + x.ledger.agent.payablePaise, 0) && rahulRow.paidPaise === rahulRecords.reduce((n, x) => n + x.ledger.agent.paidPaise, 0) && rahulRow.outstandingPaise === rahulRow.payablePaise - rahulRow.paidPaise, rahulRow);

  // ---- agents: their own side only ----
  const mine = (await call('GET', '/v1/app/commissions?limit=100', { token: rahul.token })).json.data.commissions;
  check('Agent list: only their commissions, no agency figures', mine.length > 0 && mine.every((x) => String(x.agentId) === String(rahul.id) && x.ledger.agency === null) && !mine.some((x) => x._id === b));
  const agentSummary = (await call('GET', '/v1/app/commissions/summary', { token: rahul.token })).json.data;
  check('Agent summary: no agency totals, correct own totals', agentSummary.agency === null && agentSummary.agent.payablePaise === rahulRow.payablePaise && agentSummary.agent.paidPaise === rahulRow.paidPaise && agentSummary.unallocated.incoming.amountPaise === 0, agentSummary);
  const agentByAgent = (await call('GET', '/v1/app/commissions/by-agent', { token: rahul.token })).json.data;
  check('By agent, as an agent: only their own row', agentByAgent.length === 1 && String(agentByAgent[0].agent?._id) === String(rahul.id) && agentByAgent[0].payablePaise === rahulRow.payablePaise, agentByAgent);
  const agentPays = (await call('GET', '/v1/app/commissions/payments?limit=100', { token: rahul.token })).json.data;
  check('Agent payments: only payouts to them, never receipts', agentPays.length > 0 && agentPays.every((p) => p.direction === 'outgoing' && String(p.agentId) === String(rahul.id)));
  check('Agent can’t open a receipt', (await call('GET', `/v1/app/commissions/payments/${d.json.data._id}`, { token: rahul.token })).status === 404);
  check('Agent can’t open another agent’s payout', (await call('GET', `/v1/app/commissions/payments/${(await pay('outgoing', priya.id, 10)).json.data._id}`, { token: rahul.token })).status === 404);
  const agentReport = await call('GET', '/v1/app/reports/expected-commission?limit=200', { token: rahul.token });
  const reportRow = agentReport.json.data?.rows?.find((r) => r.policyNumber === (rahulView.policyNumber));
  check('Agent report: their share, not the insurer commission', agentReport.status === 200 && reportRow?.expected === 2500 && reportRow?.rate === null, reportRow);
  check('Agent report: nothing for a commission the agency keeps', !agentReport.json.data.rows.some((r) => r.policyNumber === c.policyNumber && c._id === b));
  const agentDetail = await getC(shared, rahul.token);
  check('Agent detail: their payouts only', agentDetail.allocations.length > 0 && agentDetail.allocations.every((x) => x.direction === 'outgoing') && !agentDetail.history.some((h) => h.action === 'receipt'));
  const agentCsv = await call('GET', '/v1/app/commissions/export', { token: rahul.token, raw: true });
  check('Agent export: their share, no agency columns', agentCsv.status === 200 && agentCsv.text.includes('Payable to you') && !agentCsv.text.includes('Agency') && !agentCsv.text.includes('6000.00'), agentCsv.text.slice(0, 200));
  check('Agent can’t export agency reports', (await call('GET', '/v1/app/commissions/export?report=agency-outstanding', { token: rahul.token })).status === 403);
  const agentPayExport = await call('GET', '/v1/app/commissions/export?report=payments', { token: rahul.token, raw: true });
  check('Agent payment export has only their payouts', agentPayExport.status === 200 && !agentPayExport.text.includes('Agency receipt'));
  const dash = await call('GET', '/v1/app/agents/me/dashboard', { token: rahul.token });
  check('Agent dashboard counts their share only', dash.status === 200 && dash.json.data.commission.paidPaise === rahulRow.paidPaise && dash.json.data.commission.paidPaise + dash.json.data.commission.approvedPaise + dash.json.data.commission.pendingPaise === rahulRow.payablePaise, dash.json.data?.commission);

  // ---- permissions ----
  for (const [method, url, b2] of [['POST', '/v1/app/commissions/payments', { direction: 'incoming', insuranceCompanyId: star, amountPaise: 100, paymentDate: today, mode: 'UPI', idempotencyKey: key() }], ['POST', `/v1/app/commissions/payments/${unId}/allocate`, { allocations: [{ commissionId: ov, amountPaise: 1 }], idempotencyKey: key() }], ['POST', `/v1/app/commissions/payments/${unId}/reverse`, { reason: 'Nope nope' }], ['POST', `/v1/app/commissions/${f}/adjust`, { agencyAdjustmentPaise: 1, reason: 'Nope', idempotencyKey: key() }], ['POST', `/v1/app/commissions/${f}/hold`, { onHold: true }], ['GET', `/v1/app/commissions/payments/eligible?direction=incoming&insuranceCompanyId=${star}`]]) {
    check(`Agent refused: ${method} ${url.replace(/[a-f0-9]{24}/g, ':id').split('?')[0]}`, (await call(method, url, { token: rahul.token, body: b2 })).status === 403);
  }
  const reader = await join(owner, 'reader@co.in', 'staff', ['commissions.read']);
  check('Staff with view only: can read', (await call('GET', '/v1/app/commissions/payments', { token: reader.token })).status === 200 && (await call('GET', '/v1/app/commissions/summary', { token: reader.token })).status === 200);
  check('Staff with view only: can’t record a payment', (await call('POST', '/v1/app/commissions/payments', { token: reader.token, body: { direction: 'incoming', insuranceCompanyId: star, amountPaise: 100, paymentDate: today, mode: 'UPI', idempotencyKey: key() } })).status === 403);
  check('Staff with view only: can’t export', (await call('GET', '/v1/app/commissions/export', { token: reader.token })).status === 403);
  const none = await join(owner, 'noperm@co.in', 'staff', ['customers.read']);
  check('Staff without permission: payments refused', (await call('GET', '/v1/app/commissions/payments', { token: none.token })).status === 403);

  // ---- tenant isolation ----
  check('Isolation: another company can’t open a commission', (await call('GET', `/v1/app/commissions/${shared}`, { token: other })).status === 404);
  check('Isolation: another company can’t open a payment', (await call('GET', `/v1/app/commissions/payments/${unId}`, { token: other })).status === 404);
  check('Isolation: another company’s list is clean', !(await call('GET', '/v1/app/commissions/payments?limit=100', { token: other })).json.data.some((p) => p._id === unId));
  const crossPay = (await call('POST', '/v1/app/insurers', { token: other, body: { name: 'Other Co Insurer' } })).json.data.id;
  const otherPayment = await call('POST', '/v1/app/commissions/payments', { token: other, body: { direction: 'incoming', insuranceCompanyId: crossPay, amountPaise: 1000, paymentDate: today, mode: 'UPI', idempotencyKey: key(), allocations: [{ commissionId: ov, amountPaise: 100 }] } });
  check('Isolation: can’t allocate to another company’s commission', otherPayment.status === 400 && otherPayment.json.code === 'COMMISSION_NOT_FOUND', otherPayment.json);
  check('Isolation: can’t pay into another company’s insurer', (await call('POST', '/v1/app/commissions/payments', { token: other, body: { direction: 'incoming', insuranceCompanyId: star, amountPaise: 100, paymentDate: today, mode: 'UPI', idempotencyKey: key() } })).json.code === 'INSURER_NOT_FOUND');
  check('Isolation: can’t pay another company’s agent', (await call('POST', '/v1/app/commissions/payments', { token: other, body: { direction: 'outgoing', agentId: rahul.id, amountPaise: 100, paymentDate: today, mode: 'UPI', idempotencyKey: key() } })).json.code === 'AGENT_NOT_FOUND');
  check('Isolation: can’t reverse another company’s payment', (await call('POST', `/v1/app/commissions/payments/${unId}/reverse`, { token: other, body: { reason: 'Attack attempt' } })).status === 404);
  check('Isolation: can’t adjust another company’s commission', (await call('POST', `/v1/app/commissions/${f}/adjust`, { token: other, body: { agencyAdjustmentPaise: 1, reason: 'Attack', idempotencyKey: key() } })).status === 404);

  // ---- exports ----
  const csv = async (q) => call('GET', `/v1/app/commissions/export${q}`, { token: owner, raw: true });
  const lines = (t) => t.replace(/^﻿/, '').trim().split('\r\n');
  const all = await csv('');
  check('Export: every policy record with both ledgers', all.status === 200 && lines(all.text).length === list.length + 1 && all.text.includes('Agency received') && all.text.includes('Agent paid'), lines(all.text).length);
  const out = await csv('?report=agency-outstanding');
  check('Export: agency outstanding only', out.status === 200 && lines(out.text).length - 1 === live.filter((x) => x.ledger.agency.outstandingPaise > 0).length, [lines(out.text).length - 1, live.filter((x) => x.ledger.agency.outstandingPaise > 0).length]);
  const agentOut = await csv('?report=agent-outstanding');
  check('Export: agent outstanding only', lines(agentOut.text).length - 1 === live.filter((x) => (x.ledger.agent?.outstandingPaise ?? 0) > 0).length);
  const agentPaid = await csv('?report=agent-paid');
  check('Export: agent paid only', lines(agentPaid.text).length - 1 === live.filter((x) => (x.ledger.agent?.paidPaise ?? 0) > 0).length);
  const receipts = await csv('?report=receipts');
  check('Export: receipts only', receipts.status === 200 && receipts.text.includes('Agency receipt') && !receipts.text.includes('Agent payout'));
  const allocationsCsv = await csv('?report=allocations&direction=outgoing');
  check('Export: allocation details', allocationsCsv.status === 200 && allocationsCsv.text.includes('Agent payout') && !allocationsCsv.text.includes('Agency receipt'));
  const byAgentCsv = await csv('?report=by-agent');
  check('Export: by-agent summary, one row per agent', byAgentCsv.status === 200 && lines(byAgentCsv.text).length - 1 === byAgent.length && byAgentCsv.text.includes('rahul.agent'), lines(byAgentCsv.text).length);
  const sortedCsv = await csv('?sortBy=policyNumber&sortDir=desc');
  const shownFirst = (await call('GET', '/v1/app/commissions?sortBy=policyNumber&sortDir=desc&limit=1', { token: owner })).json.data.commissions[0].policyNumber;
  check('Export follows the table’s sort', lines(sortedCsv.text)[1].startsWith(`"${shownFirst}"`), [shownFirst, lines(sortedCsv.text)[1].slice(0, 20)]);
  const policySorted = await call('GET', '/v1/app/policies/export?sortBy=policyNumber&sortDir=desc', { token: owner, raw: true });
  const policyFirst = (await call('GET', '/v1/app/policies?sortBy=policyNumber&sortDir=desc&limit=1', { token: owner })).json.data[0].policyNumber;
  check('Policy export follows the table’s sort', policySorted.status === 200 && lines(policySorted.text)[1].startsWith(`"${policyFirst}"`), [policyFirst, lines(policySorted.text)[1].slice(0, 20)]);
  const statusSorted = await call('GET', '/v1/app/policies/export?sortBy=status&sortDir=asc', { token: owner, raw: true });
  check('Policy export can sort by status', statusSorted.status === 200 && lines(statusSorted.text).length > 1);
  check('Export refuses an invalid sort', (await call('GET', '/v1/app/policies/export?sortBy=password', { token: owner })).status === 400);
  const familyA = await call('POST', '/v1/app/family-groups', { token: owner, body: { name: 'Zz Export Big', members: [{ name: 'One Person', relationship: 'Self' }, { name: 'Two Person', relationship: 'Wife' }] } });
  await call('POST', '/v1/app/family-groups', { token: owner, body: { name: 'Zz Export Small', members: [{ name: 'Solo Person', relationship: 'Self' }] } });
  const familySorted = await call('GET', '/v1/app/family-groups/export?search=Zz%20Export&sortBy=members&sortDir=desc', { token: owner, raw: true });
  check('Family export follows the table’s sort', familyA.status === 201 && lines(familySorted.text)[1].startsWith('"Zz Export Big"') && lines(familySorted.text)[3].startsWith('"Zz Export Small"'), lines(familySorted.text).slice(1, 4));
  for (const report of ['policy-register', 'expected-commission', 'client-portfolio', 'renewals']) {
    const hub = (await call('GET', '/v1/app/reports', { token: owner })).json.data;
    const key = hub.find((r) => r.key === report)?.key ?? hub[0].key;
    const file = await call('GET', `/v1/app/reports/${key}/export`, { token: owner, raw: true });
    check(`Report export works: ${key}`, file.status === 200 && lines(file.text).length >= 1, file.status);
  }
  const filtered = await csv(`?search=${encodeURIComponent('CM-1')}&settlement=Settled`);
  check('Export follows the page’s filters', lines(filtered.text).slice(1).every((l) => l.includes('Settled')));

  // ---- older records (saved before the ledger) ----
  const coll = db.db().collection('commissions');
  const legacyBase = (policyId, status, agentId) => ({ tenantId: new ObjectId(tidOf(owner)), policyId: new ObjectId(policyId), policyNumber: `LEGACY-${policyId.slice(-4)}`, agentId: agentId ? new ObjectId(agentId) : null, product: 'Health', insurer: 'E2E Star Insurance', insuranceCompanyId: new ObjectId(star), premiumBasis: 'Net', premiumPaise: 1_000_000, calculation: 'Percentage', rateBp: 1000, fixedPaise: null, commissionPaise: 100_000, tdsBp: 500, tdsPaise: 5_000, payoutPaise: 95_000, status, isOpen: status !== 'Cancelled', notes: 'Old note', paidAt: status === 'Paid' ? new Date('2026-01-10') : null, paymentReference: status === 'Paid' ? 'OLD-NEFT' : null, createdBy: new ObjectId(rahul.id), updatedBy: new ObjectId(rahul.id), history: [], createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01') });
  const legacyPaid = (await coll.insertOne(legacyBase(await makePolicy(star, rahul.id), 'Paid', rahul.id))).insertedId.toString();
  const legacyApproved = (await coll.insertOne(legacyBase(await makePolicy(star, rahul.id), 'Approved', rahul.id))).insertedId.toString();
  const legacyPending = (await coll.insertOne(legacyBase(await makePolicy(), 'Pending', null))).insertedId.toString();
  c = await getC(legacyPaid);
  check('Older Paid record: amounts, TDS, reference and notes intact', c.commissionPaise === 100_000 && c.tdsPaise === 5_000 && c.payoutPaise === 95_000 && c.paymentReference === 'OLD-NEFT' && c.notes === 'Old note', c);
  check('Older Paid record: not invented as settled or outstanding', c.ledger.agency.status === 'Paid Earlier' && c.ledger.agency.receivedPaise === 0 && c.ledger.agency.outstandingPaise === 0 && c.allocations.length === 0, c.ledger);
  check('Older record with agent: no agent share invented', c.ledger.distribution === 'unset' && c.ledger.agent === null);
  const legacyView = await getC(legacyApproved, rahul.token);
  check('Older record: the agent still sees it as before', legacyView.payoutPaise === 95_000 && legacyView.commissionPaise === 100_000);
  check('Older Approved record can be settled from the insurer', (await pay('incoming', star, 950, [[legacyApproved, 950]])).status === 201 && (await agencyOf(legacyApproved)).status === 'Settled');
  check('Older record has no agent payout until a share is set', (await pay('outgoing', rahul.id, 10, [[legacyPending, 10]])).status === 400);
  const edited = await call('PATCH', `/v1/app/commissions/${legacyPending}`, { token: owner, body: { notes: 'Edited' } });
  check('Older Pending record can still be edited', edited.status === 200 && edited.json.data.payoutPaise === 95_000 && edited.json.data.ledger.distribution === 'agency', edited.json);
  const sAfter = (await call('GET', '/v1/app/commissions/summary', { token: owner })).json.data;
  check('Summary lists older Paid records apart', sAfter.paidEarlier.count >= 1 && sAfter.needsShare >= 1, sAfter);
  const legacyDirect = await coll.findOne({ _id: new ObjectId(legacyPaid) });
  check('Reading never rewrites an older record', !('distribution' in legacyDirect) && !('agencyReceivedPaise' in legacyDirect));
  const backPaid = (await coll.insertOne(legacyBase(await makePolicy(star, rahul.id), 'Approved', rahul.id))).insertedId.toString();
  const oldPaid = await call('POST', `/v1/app/commissions/${backPaid}/status`, { token: owner, body: { status: 'Paid', paymentReference: 'NEFT-OLD-FLOW' } });
  check('"Mark paid" still works for older records with no share', oldPaid.status === 200 && oldPaid.json.data.status === 'Paid', oldPaid.json);
  await db.close();
} catch (error) {
  check('test run finished without an error', false, error?.stack ?? String(error));
} finally {
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${server.pid} /T /F`, { stdio: 'ignore' });
    else server.kill();
  } catch { /* already stopped */ }
  await rs.stop();
}

console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nAll ${passes} commission checks passed`);
process.exit(failures ? 1 : 0);
