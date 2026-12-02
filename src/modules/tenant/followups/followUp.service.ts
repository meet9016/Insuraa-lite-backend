/**
 * Follow-up business logic for the current tenant.
 *
 * - A follow-up belongs to a policy the member can see (policyAccess.ts). Agents see and change
 *   only follow-ups of the policies assigned to them; the follow-up "belongs" to whoever has the
 *   policy now, so a reassigned policy brings its follow-ups along.
 * - Dates and times are entered in India time (Asia/Kolkata, +05:30) and stored in UTC. A new or
 *   rescheduled follow-up must be in the future.
 * - Scheduling never changes an earlier follow-up. Rescheduling closes the old one as Rescheduled
 *   and creates a new Pending one linked to it. Completed, Cancelled and Rescheduled are final.
 * - Overdue = Pending and past its time (computed, never stored). The lists never overlap:
 *   Overdue (time passed), Today (later today), Pending (tomorrow on); see followUp.validation.ts.
 * - A follow-up can be about a customer without a policy (a lead). Staff see all of them; an agent those
 *   of customers they own, and the ones they made for a customer they can still see.
 * - The creator is always the signed-in member (an agent who schedules one is its creator).
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { assertObjectId, accessiblePolicyIds, findAccessiblePolicy } from '../policies/policyAccess.js';
import { agentRefs } from '../agents/agent.directory.js';
import { getContext } from '../../../core/context/requestContext.js';
import { scopeAgentIds } from '../policies/policyAccess.js';
import { accessibleCustomerIds, assertCustomerAccess } from '../customers/customerAccess.js';
import { IFollowUp } from './followUp.model.js';
import { CloseFollowUpInput, CreateFollowUpInput, ListFollowUpsQuery, RescheduleFollowUpInput } from './followUp.validation.js';

const IST = '+05:30';
const DAY_MS = 86_400_000;

/** "2026-11-03" + "14:30" (India time) -> Date. */
export const indiaTime = (date: string, time: string) => {
  const d = new Date(`${date}T${time}:00${IST}`);
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest('Invalid date or time.');
  return d;
};

/** Start of today and of tomorrow in India time. */
export const indiaToday = (now = new Date()) => {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const start = new Date(`${day}T00:00:00${IST}`);
  return { start, end: new Date(start.getTime() + DAY_MS) };
};

export const effectiveStatus = (f: Pick<IFollowUp, 'status' | 'dueAt'>, now = new Date()) => (f.status === 'Pending' && f.dueAt.getTime() < now.getTime() ? 'Overdue' : f.status);

export const assertFuture = (dueAt: Date) => {
  // A minute of slack for the time it takes to submit the form.
  if (dueAt.getTime() < Date.now() - 60_000) throw ApiError.badRequest('Choose a date and time in the future.', 'FOLLOW_UP_IN_PAST');
};

/** Filter of the follow-ups the member may see: {} for staff. */
export const followUpScope = async (): Promise<Record<string, unknown>> => {
  const agents = scopeAgentIds();
  if (!agents) return {};
  const [policyIds, owned, visible] = await Promise.all([accessiblePolicyIds(), tenantModels().Customer.distinct('_id', { ownerAgentId: { $in: agents } }), accessibleCustomerIds()]);
  return { $or: [{ policyId: { $in: policyIds } }, { policyId: null, customerId: { $in: owned } }, { policyId: null, customerId: { $in: visible }, createdBy: getContext()?.userId }] };
};

/** Policy number, insured name and current agent of each row. */
const present = async (rows: IFollowUp[]) => {
  const { Policy, Customer } = tenantModels();
  const policies = await Policy.find({ _id: { $in: rows.map((r) => r.policyId).filter((x): x is Types.ObjectId => !!x) } }).select('policyNumber type insurer customerId agentId endDate').lean();
  const [customers, agents, withUsers] = await Promise.all([
    Customer.find({ _id: { $in: [...policies.map((p) => p.customerId), ...rows.map((r) => r.customerId).filter((x): x is Types.ObjectId => !!x)] } }).select('name phone').lean(),
    agentRefs(policies.map((p) => p.agentId)),
    attachUsers(rows.map((r) => ({ ...r })), ['createdBy', 'closedBy']),
  ]);
  const customerById = new Map(customers.map((c) => [c._id.toString(), { name: c.name, phone: c.phone }]));
  const policyById = new Map(
    policies.map((p) => [
      p._id.toString(),
      { _id: p._id, policyNumber: p.policyNumber, type: p.type, insurer: p.insurer, endDate: p.endDate, customer: customerById.get(p.customerId.toString()) ?? null, agent: p.agentId ? (agents.get(p.agentId.toString()) ?? null) : null },
    ])
  );
  const now = new Date();
  return withUsers.map((r) => ({ ...r, effectiveStatus: effectiveStatus(r as IFollowUp, now), policy: (r.policyId && policyById.get(r.policyId.toString())) || null, customer: r.customerId ? { _id: r.customerId, ...(customerById.get(r.customerId.toString()) ?? { name: '', phone: '' }) } : null }));
};

/** The follow-up as a document, if its policy is one the member can see; else 404. */
const loadScoped = async (id: string) => {
  assertObjectId(id, 'follow-up');
  const followUp = await tenantModels().FollowUp.findOne({ $and: [{ _id: new Types.ObjectId(id) }, await followUpScope()] });
  if (!followUp) throw ApiError.notFound('Follow-up not found');
  return followUp;
};

const assertPending = (f: IFollowUp) => {
  if (f.status !== 'Pending') throw ApiError.badRequest(`This follow-up is already ${f.status.toLowerCase()}.`, 'FOLLOW_UP_CLOSED');
};

export const create = async (input: CreateFollowUpInput, actorId: Types.ObjectId) => {
  const policy = input.policyId ? await findAccessiblePolicy(input.policyId, '_id status') : null;
  if (!policy) {
    await assertCustomerAccess(input.customerId!);
    if (!(await tenantModels().Customer.exists({ _id: new Types.ObjectId(input.customerId!) }))) throw ApiError.notFound('Customer not found');
  }
  if (policy?.status === 'Cancelled') throw ApiError.badRequest('Cancelled policies cannot get follow-ups.', 'POLICY_CLOSED');
  const dueAt = indiaTime(input.date, input.time);
  assertFuture(dueAt);
  const doc = await tenantModels().FollowUp.create({
    policyId: policy?._id ?? null,
    customerId: policy ? null : new Types.ObjectId(input.customerId!),
    dueAt,
    type: input.type ?? 'General',
    priority: input.priority ?? 'Normal',
    notes: input.notes || null,
    status: 'Pending',
    createdBy: actorId,
    updatedBy: actorId,
    history: [{ at: new Date(), by: actorId, action: 'scheduled', from: null, to: dueAt.toISOString() }],
  });
  const [out] = await present([doc.toObject() as IFollowUp]);
  return out;
};

export const updateNotes = async (id: string, input: { notes?: string; type?: IFollowUp['type']; priority?: IFollowUp['priority'] }, actorId: Types.ObjectId) => {
  const f = await loadScoped(id);
  assertPending(f);
  if (input.notes !== undefined) f.notes = input.notes || null;
  if (input.type) f.type = input.type;
  if (input.priority) f.priority = input.priority;
  f.updatedBy = actorId;
  f.history.push({ at: new Date(), by: actorId, action: 'notes', from: null, to: null });
  await f.save();
  const [out] = await present([f.toObject() as IFollowUp]);
  return out;
};

export const complete = async (id: string, input: CloseFollowUpInput, actorId: Types.ObjectId) => {
  const f = await loadScoped(id);
  assertPending(f);
  const now = new Date();
  f.set({ status: 'Completed', outcome: input.outcome || null, closedAt: now, closedBy: actorId, updatedBy: actorId });
  f.history.push({ at: now, by: actorId, action: 'status', from: 'Pending', to: 'Completed' });
  await f.save();
  const [out] = await present([f.toObject() as IFollowUp]);
  return out;
};

export const cancel = async (id: string, input: CloseFollowUpInput, actorId: Types.ObjectId) => {
  const f = await loadScoped(id);
  assertPending(f);
  const now = new Date();
  f.set({ status: 'Cancelled', outcome: input.outcome || null, closedAt: now, closedBy: actorId, updatedBy: actorId });
  f.history.push({ at: now, by: actorId, action: 'status', from: 'Pending', to: 'Cancelled' });
  await f.save();
  const [out] = await present([f.toObject() as IFollowUp]);
  return out;
};

/** Closes this one as Rescheduled and creates the new Pending follow-up (returned). */
export const reschedule = async (id: string, input: RescheduleFollowUpInput, actorId: Types.ObjectId) => {
  const { FollowUp } = tenantModels();
  const old = await loadScoped(id);
  assertPending(old);
  const dueAt = indiaTime(input.date, input.time);
  assertFuture(dueAt);
  const now = new Date();
  const next = await FollowUp.create({
    policyId: old.policyId,
    customerId: old.customerId,
    dueAt,
    type: old.type ?? 'General',
    priority: old.priority ?? 'Normal',
    notes: input.notes !== undefined ? input.notes || null : (old.notes ?? null),
    status: 'Pending',
    rescheduledFromId: old._id,
    createdBy: actorId,
    updatedBy: actorId,
    history: [{ at: now, by: actorId, action: 'rescheduled_from', from: old.dueAt.toISOString(), to: dueAt.toISOString() }],
  });
  // Only close the old one if it is still Pending (two people rescheduling at once: one wins).
  const closed = await FollowUp.updateOne(
    { _id: old._id, status: 'Pending' },
    { $set: { status: 'Rescheduled', rescheduledToId: next._id, closedAt: now, closedBy: actorId, updatedBy: actorId }, $push: { history: { at: now, by: actorId, action: 'status', from: 'Pending', to: 'Rescheduled' } } }
  );
  if (closed.modifiedCount !== 1) {
    await FollowUp.deleteOne({ _id: next._id });
    throw ApiError.conflict('This follow-up was changed by someone else. Reload and try again.', 'FOLLOW_UP_CLOSED');
  }
  const [out] = await present([next.toObject() as IFollowUp]);
  return out;
};

/** Pending follow-ups by list (the three never overlap). */
const pendingWindow = (view: 'today' | 'pending' | 'overdue', now: Date): Record<string, unknown> => {
  const today = indiaToday(now);
  if (view === 'overdue') return { status: 'Pending', dueAt: { $lt: now } };
  if (view === 'today') return { status: 'Pending', dueAt: { $gte: now, $lt: today.end } };
  return { status: 'Pending', dueAt: { $gte: today.end } };
};

/** Today / upcoming (pending, tomorrow on) / overdue counts in the member's scope. */
export const followUpCounts = async (now = new Date()) => {
  const { FollowUp } = tenantModels();
  const scope = await followUpScope();
  const [today, upcoming, overdue] = await Promise.all((['today', 'pending', 'overdue'] as const).map((v) => FollowUp.countDocuments({ $and: [scope, pendingWindow(v, now)] })));
  return { today, upcoming, overdue };
};

/**
 * Follow-ups the member can see, by list (FOLLOW_UP_VIEWS). from / to: days (India time) for the
 * calendar; policyId: one policy's history.
 */
export const list = async (q: ListFollowUpsQuery) => {
  const { FollowUp, Policy, Customer } = tenantModels();
  const and: Record<string, unknown>[] = [await followUpScope()];
  if (q.customerId) {
    await assertCustomerAccess(q.customerId);
    and.push({ customerId: new Types.ObjectId(q.customerId) });
  }
  if (q.policyId) {
    await findAccessiblePolicy(q.policyId, '_id');
    and.push({ policyId: new Types.ObjectId(q.policyId) });
  }
  const now = new Date();
  if (q.view === 'today' || q.view === 'pending' || q.view === 'overdue') and.push(pendingWindow(q.view, now));
  else if (q.view === 'open') and.push({ status: 'Pending' });
  else if (q.view === 'completed') and.push({ status: 'Completed' });
  else if (q.view === 'cancelled') and.push({ status: { $in: ['Cancelled', 'Rescheduled'] } });
  if (q.from || q.to) {
    and.push({ dueAt: { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00${IST}`) } : {}), ...(q.to ? { $lt: new Date(new Date(`${q.to}T00:00:00${IST}`).getTime() + DAY_MS) } : {}) } });
  }
  if (q.type) and.push({ type: q.type });
  if (q.priority) and.push({ priority: q.priority });
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    const customers = await Customer.find({ name: rx }).select('_id').limit(200).lean();
    const policies = await Policy.find({ $or: [{ policyNumber: rx }, ...(customers.length ? [{ customerId: { $in: customers.map((c) => c._id) } }] : [])] }).select('_id').limit(500).lean();
    and.push({ $or: [{ notes: rx }, { policyId: { $in: policies.map((p) => p._id) } }, { customerId: { $in: customers.map((c) => c._id) } }] });
  }
  const filter = and.length ? { $and: and } : {};
  // Pending lists soonest first; history views newest first.
  const sort: Record<string, 1 | -1> = q.sortBy ? { [q.sortBy]: q.sortDir === 'desc' ? -1 : 1, ...(q.sortBy === 'dueAt' ? {} : { dueAt: 1 }), _id: 1 } : ['today', 'pending', 'overdue', 'open'].includes(q.view) ? { dueAt: 1 } : { dueAt: -1 };
  const [rows, total, counts] = await Promise.all([
    FollowUp.find(filter).select('-history').sort(sort).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    FollowUp.countDocuments(filter),
    followUpCounts(now),
  ]);
  return {
    followUps: await present(rows as IFollowUp[]),
    counts: { today: counts.today, pending: counts.upcoming, overdue: counts.overdue },
    total,
    page: q.page,
    limit: q.limit,
    totalPages: Math.ceil(total / q.limit),
  };
};

/**
 * A month of the calendar (India time), month: "2026-11": counts per day by effective status
 * (Overdue for pending ones whose time has passed) and the follow-ups themselves (up to 500, with
 * time, policy and customer) so each one can be opened from the calendar. Rescheduled entries are
 * left out (their new date is shown instead).
 */
export const calendar = async (month: string) => {
  const [y, m] = month.split('-').map(Number);
  const start = new Date(`${month}-01T00:00:00${IST}`);
  const end = new Date(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01T00:00:00${IST}`);
  const rows = await tenantModels()
    .FollowUp.find({ $and: [{ dueAt: { $gte: start, $lt: end }, status: { $ne: 'Rescheduled' } }, await followUpScope()] })
    .select('-history')
    .sort({ dueAt: 1 })
    .limit(500)
    .lean();
  const events = await present(rows as IFollowUp[]);
  const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
  const days: Record<string, Record<string, number>> = {};
  for (const e of events) {
    const d = (days[dayOf.format(e.dueAt)] ??= {});
    d[e.effectiveStatus] = (d[e.effectiveStatus] ?? 0) + 1;
  }
  return { month, days, events, truncated: rows.length === 500 };
};
