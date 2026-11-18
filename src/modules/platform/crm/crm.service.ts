/**
 * Insuraa's client relationship management (platform data): who looks after which client, what
 * was discussed with them, and the follow-ups that came out of it.
 *
 * Every function takes the acting platform user (CrmActor). A super admin sees every client; a
 * staff member sees ONLY the clients assigned to them (tenant.crm.assignedStaffId): any other
 * client id answers 404, exactly like one that does not exist. Routes add the coarse guard
 * (requirePlatformTeam / requirePlatform); this file is where the per-client rule lives.
 *
 * - Notes (clientNote.model.ts) are history: written once, never edited or deleted. A note can
 *   schedule a follow-up; the follow-up is completed (optionally with an outcome note, which may
 *   schedule the next one), cancelled or rescheduled. Each change keeps tenant.crm summaries
 *   (lastInteractionAt, nextFollowUpAt) in step and is audited on the client.
 * - Assignment (super admin only, through StaffService): sets tenant.crm.assignedStaffId and moves
 *   the client's pending follow-ups to the new person.
 * - Dashboards: the staff dashboard (own clients; all clients for a super admin) and the super
 *   admin sales overview, counted from stored activity, notes and follow-ups only.
 *
 * Client data (customers, policies) is never read here: only platform records about the company.
 */
import { ClientSession, Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { withTransaction } from '../../../core/db/transaction.js';
import { Tenant, ITenant } from '../tenants/tenant.model.js';
import { User } from '../users/user.model.js';
import { Membership } from '../memberships/membership.model.js';
import { effectiveState, trialDaysLeft } from '../tenants/tenantLifecycle.js';
import { lifecycleOf } from '../tenants/tenantLifecycle.service.js';
import * as AuditService from '../audit/audit.service.js';
import { ClientNote, IClientNote } from './clientNote.model.js';
import {
  ACTIVE_WINDOW_DAYS,
  CRM_HIDDEN_STATES,
  RECENT_INTERACTION_DAYS,
  activityCondition,
  clientFilter,
  dayBounds,
  daysAgo,
  loadClientExtras,
  pageOfClientIds,
} from './clientQuery.js';
import { ClientListFilters, CompleteFollowUpBody, CreateNoteBody, FollowUpsQuery, NotesQuery, RescheduleFollowUpBody } from './crm.validation.js';

/** The signed-in platform user (from the token, never from the request body). */
export interface CrmActor {
  id: Types.ObjectId;
  name: string;
  isSuperAdmin: boolean;
}

/** A follow-up may be scheduled this far in the past (clock drift / slow form), not more. */
const PAST_TOLERANCE_MS = 5 * 60 * 1000;
const VISIBLE = { 'lifecycle.state': { $nin: CRM_HIDDEN_STATES } };

const audit = (actor: CrmActor, action: string, tenantId: Types.ObjectId, metadata: Record<string, unknown>, session?: ClientSession) =>
  AuditService.record({ actor: { kind: 'user', id: actor.id.toString() }, action, resourceType: 'Tenant', resourceId: tenantId.toString(), metadata }, session);

/** The tenant filter limiting a staff member to their own clients (nothing for a super admin). */
const ownClients = (actor: CrmActor) => (actor.isSuperAdmin ? {} : { 'crm.assignedStaffId': actor.id });

/** The client, if this actor may see it; otherwise 404 (never reveals that it exists). */
const accessibleClient = async (actor: CrmActor, id: string | Types.ObjectId) => {
  if (!Types.ObjectId.isValid(String(id))) throw ApiError.notFound('Client not found.');
  const tenant = await Tenant.findOne({ _id: id, ...VISIBLE, ...ownClients(actor) }).lean();
  if (!tenant) throw ApiError.notFound('Client not found.');
  return tenant as ITenant;
};

/** Ids of the clients currently assigned to a staff member. */
const assignedClientIds = async (staffId: Types.ObjectId) => (await Tenant.find({ 'crm.assignedStaffId': staffId, ...VISIBLE }).select('_id').lean()).map((t) => t._id);

/** Recomputes the client's next pending follow-up. */
const refreshNextFollowUp = async (tenantId: Types.ObjectId, session?: ClientSession) => {
  const next = await ClientNote.findOne({ tenantId, 'followUp.status': 'PENDING' }).sort({ 'followUp.dueAt': 1 }).select('followUp.dueAt').session(session ?? null).lean();
  await Tenant.updateOne({ _id: tenantId }, { $set: { 'crm.nextFollowUpAt': next?.followUp?.dueAt ?? null } }, { session });
};

const assertFuture = (dueAt: Date, now = new Date()) => {
  if (dueAt.getTime() < now.getTime() - PAST_TOLERANCE_MS) throw ApiError.badRequest('Choose a follow-up time in the future.', 'FOLLOW_UP_IN_PAST');
};

// ---------------- views ----------------

type NamedRef = { _id: Types.ObjectId; name?: string } | Types.ObjectId | null | undefined;
const refView = (r: NamedRef) => (r && typeof r === 'object' && 'name' in r ? { id: r._id.toString(), name: r.name ?? '' } : r ? { id: r.toString(), name: '' } : null);

const noteView = (n: IClientNote, now = new Date()) => {
  const f = n.followUp;
  return {
    id: n._id.toString(),
    tenantId: n.tenantId.toString(),
    body: n.body,
    interactionType: n.interactionType,
    interactedAt: n.interactedAt,
    author: { id: n.authorId.toString(), name: n.authorName },
    completesFollowUpOf: n.completesFollowUpOf?.toString() ?? null,
    createdAt: n.createdAt,
    followUp: f
      ? {
          dueAt: f.dueAt,
          status: f.status,
          reason: f.reason ?? null,
          overdue: f.status === 'PENDING' && f.dueAt.getTime() < now.getTime(),
          assignee: refView(f.assigneeId as NamedRef),
          closedAt: f.closedAt ?? null,
          closedBy: refView(f.closedBy as NamedRef),
          outcomeNoteId: f.outcomeNoteId?.toString() ?? null,
        }
      : null,
  };
};

type PopulatedTenant = Omit<ITenant, 'ownerUserId' | 'currentPlanId'> & {
  ownerUserId?: { _id: Types.ObjectId; name: string; email: string; phone?: string } | Types.ObjectId | null;
  currentPlanId?: { _id: Types.ObjectId; name: string; code: string } | Types.ObjectId | null;
};

/** What staff see of a client: company, contact, subscription, activity, CRM. No infrastructure. */
const clientRow = (t: PopulatedTenant, extras: Awaited<ReturnType<typeof loadClientExtras>>) => {
  const lc = lifecycleOf(t as ITenant);
  const owner = t.ownerUserId && typeof t.ownerUserId === 'object' && 'email' in t.ownerUserId ? t.ownerUserId : null;
  const plan = t.currentPlanId && typeof t.currentPlanId === 'object' && 'name' in t.currentPlanId ? t.currentPlanId : null;
  return {
    id: t._id.toString(),
    name: t.name,
    slug: t.slug,
    origin: t.origin ?? null,
    createdAt: t.createdAt,
    owner: owner ? { name: owner.name, email: owner.email, phone: owner.phone ?? null } : null,
    contact: { phone: t.contact?.phone ?? null },
    lifecycleState: effectiveState(lc),
    trialEndsAt: lc.trialEndsAt ?? null,
    trialDaysLeft: trialDaysLeft(lc),
    plan: plan ? { name: plan.name, code: plan.code } : null,
    subscription: extras.subscriptionOf(t as ITenant),
    usage: t.usage,
    assignedStaff: extras.staffOf(t as ITenant),
    activity: { lastLoginAt: t.activity?.lastLoginAt ?? null, lastActiveAt: t.activity?.lastActiveAt ?? null },
    crm: { assignedAt: t.crm?.assignedAt ?? null, lastInteractionAt: t.crm?.lastInteractionAt ?? null, nextFollowUpAt: t.crm?.nextFollowUpAt ?? null },
  };
};

// ---------------- clients ----------------

/** Staff: their own clients only (whatever staffId they send). Super admin: every client. */
export const listClients = async (actor: CrmActor, q: ClientListFilters) => {
  const filter = await clientFilter(q, { staffId: actor.isSuperAdmin ? undefined : actor.id, hideClosed: true });
  const { ids, total, totalPages } = await pageOfClientIds(filter, q);
  const docs = (await Tenant.find({ _id: { $in: ids } })
    .populate('ownerUserId', 'name email phone')
    .populate('currentPlanId', 'name code')
    .lean()) as unknown as PopulatedTenant[];
  const byId = new Map(docs.map((d) => [d._id.toString(), d]));
  const ordered = ids.map((id) => byId.get(id.toString())).filter((t): t is PopulatedTenant => !!t);
  const extras = await loadClientExtras(ordered as unknown as ITenant[]);
  return { clients: ordered.map((t) => clientRow(t, extras)), total, page: q.page, limit: q.limit, totalPages };
};

/** One client for the CRM: company details, subscription, each user's sign-in and activity. */
export const getClient = async (actor: CrmActor, id: string) => {
  const tenant = await accessibleClient(actor, id);
  const [populated, members] = await Promise.all([
    Tenant.findById(tenant._id).populate('ownerUserId', 'name email phone').populate('currentPlanId', 'name code').lean() as unknown as Promise<PopulatedTenant>,
    Membership.find({ tenantId: tenant._id, status: { $in: ['active', 'suspended'] } })
      .populate<{ userId: { _id: Types.ObjectId; name: string; email: string } | null }>('userId', 'name email')
      .select('userId role status lastLoginAt lastActiveAt joinedAt')
      .lean(),
  ]);
  const extras = await loadClientExtras([populated as unknown as ITenant]);
  const address = populated.contact?.address ?? null;
  return {
    ...clientRow(populated, extras),
    contact: { phone: populated.contact?.phone ?? null, gstNumber: populated.contact?.gstNumber ?? null, address },
    users: members
      .map((m) => ({
        name: m.userId?.name ?? '—',
        email: m.userId?.email ?? null,
        role: m.role,
        status: m.status,
        lastLoginAt: m.lastLoginAt ?? null,
        lastActiveAt: m.lastActiveAt ?? null,
      }))
      .sort((a, b) => (b.lastActiveAt?.getTime() ?? 0) - (a.lastActiveAt?.getTime() ?? 0)),
  };
};

// ---------------- notes ----------------

export const listNotes = async (actor: CrmActor, tenantId: string, q: NotesQuery) => {
  const tenant = await accessibleClient(actor, tenantId);
  const filter = { tenantId: tenant._id };
  const [notes, total] = await Promise.all([
    ClientNote.find(filter)
      .sort({ interactedAt: -1, _id: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate('followUp.assigneeId', 'name')
      .populate('followUp.closedBy', 'name')
      .lean(),
    ClientNote.countDocuments(filter),
  ]);
  const now = new Date();
  return { notes: notes.map((n) => noteView(n as IClientNote, now)), total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
};

/** Writes a note (and its follow-up) for an already-checked client. */
const writeNote = async (actor: CrmActor, tenant: ITenant, input: CreateNoteBody, extra: { completesFollowUpOf?: Types.ObjectId } = {}, session?: ClientSession) => {
  const now = new Date();
  const interactedAt = input.interactedAt ?? now;
  if (input.followUp) assertFuture(input.followUp.dueAt, now);
  // The follow-up belongs to the client's staff member; a staff member writing it is that person.
  const assigneeId = tenant.crm?.assignedStaffId ?? (actor.isSuperAdmin ? null : actor.id);
  const [note] = await ClientNote.create(
    [
      {
        tenantId: tenant._id,
        body: input.body,
        interactionType: input.interactionType,
        interactedAt,
        authorId: actor.id,
        authorName: actor.name,
        completesFollowUpOf: extra.completesFollowUpOf ?? null,
        followUp: input.followUp ? { dueAt: input.followUp.dueAt, status: 'PENDING', reason: input.followUp.reason || null, assigneeId } : null,
      },
    ],
    { session }
  );
  await Tenant.updateOne({ _id: tenant._id }, { $max: { 'crm.lastInteractionAt': interactedAt } }, { session });
  if (input.followUp) await refreshNextFollowUp(tenant._id, session);
  await audit(actor, 'crm.note.created', tenant._id, { noteId: note._id.toString(), interactionType: input.interactionType, followUpDueAt: input.followUp?.dueAt ?? null }, session);
  return note;
};

export const createNote = async (actor: CrmActor, tenantId: string, input: CreateNoteBody) => {
  const tenant = await accessibleClient(actor, tenantId);
  const note = await writeNote(actor, tenant, input);
  return noteView(note.toObject() as IClientNote);
};

// ---------------- follow-ups ----------------

/** The note carrying a follow-up, if this actor may see its client. */
const accessibleFollowUp = async (actor: CrmActor, id: string) => {
  const note = Types.ObjectId.isValid(id) ? await ClientNote.findOne({ _id: id, followUp: { $type: 'object' } }).lean() : null;
  if (!note) throw ApiError.notFound('Follow-up not found.');
  try {
    return { note, tenant: await accessibleClient(actor, note.tenantId) };
  } catch {
    throw ApiError.notFound('Follow-up not found.');
  }
};

const notPending = () => ApiError.conflict('This follow-up is already completed or cancelled.', 'FOLLOW_UP_NOT_PENDING');

/** Marks the follow-up completed and, optionally, records what happened (which may schedule the next one). */
export const completeFollowUp = async (actor: CrmActor, id: string, input: CompleteFollowUpBody) => {
  const { note, tenant } = await accessibleFollowUp(actor, id);
  const result = await withTransaction(async (session) => {
    const now = new Date();
    const claimed = await ClientNote.findOneAndUpdate(
      { _id: note._id, 'followUp.status': 'PENDING' },
      { $set: { 'followUp.status': 'COMPLETED', 'followUp.closedAt': now, 'followUp.closedBy': actor.id } },
      { returnDocument: 'after', session }
    );
    if (!claimed) throw notPending();
    let outcome: IClientNote | null = null;
    if (input.outcome) {
      outcome = (await writeNote(actor, tenant, input.outcome, { completesFollowUpOf: note._id }, session)).toObject() as IClientNote;
      await ClientNote.updateOne({ _id: note._id }, { $set: { 'followUp.outcomeNoteId': outcome._id } }, { session });
    }
    await refreshNextFollowUp(tenant._id, session);
    await audit(actor, 'crm.follow_up.completed', tenant._id, { noteId: note._id.toString(), outcomeNoteId: outcome?._id.toString() ?? null }, session);
    return outcome;
  });
  return { followUpId: note._id.toString(), outcome: result ? noteView(result) : null };
};

export const cancelFollowUp = async (actor: CrmActor, id: string, reason?: string) => {
  const { note, tenant } = await accessibleFollowUp(actor, id);
  const claimed = await ClientNote.findOneAndUpdate(
    { _id: note._id, 'followUp.status': 'PENDING' },
    { $set: { 'followUp.status': 'CANCELLED', 'followUp.closedAt': new Date(), 'followUp.closedBy': actor.id } },
    { returnDocument: 'after' }
  ).lean();
  if (!claimed) throw notPending();
  await refreshNextFollowUp(tenant._id);
  await audit(actor, 'crm.follow_up.cancelled', tenant._id, { noteId: note._id.toString(), reason: reason || null });
  return noteView(claimed as IClientNote);
};

export const rescheduleFollowUp = async (actor: CrmActor, id: string, input: RescheduleFollowUpBody) => {
  const { note, tenant } = await accessibleFollowUp(actor, id);
  assertFuture(input.dueAt);
  const claimed = await ClientNote.findOneAndUpdate(
    { _id: note._id, 'followUp.status': 'PENDING' },
    { $set: { 'followUp.dueAt': input.dueAt, ...(input.reason !== undefined ? { 'followUp.reason': input.reason || null } : {}) } },
    { returnDocument: 'after' }
  ).lean();
  if (!claimed) throw notPending();
  await refreshNextFollowUp(tenant._id);
  await audit(actor, 'crm.follow_up.rescheduled', tenant._id, { noteId: note._id.toString(), from: note.followUp?.dueAt ?? null, to: input.dueAt });
  return noteView(claimed as IClientNote);
};

/**
 * The follow-up filter for this actor. Staff: follow-ups they are responsible for, on clients
 * still assigned to them. Super admin: everyone's, optionally one staff member's or the unassigned.
 */
const followUpScope = async (actor: CrmActor, staffId?: string): Promise<Record<string, unknown>> => {
  if (!actor.isSuperAdmin) return { 'followUp.assigneeId': actor.id, tenantId: { $in: await assignedClientIds(actor.id) } };
  if (staffId === 'unassigned') return { 'followUp.assigneeId': null };
  if (staffId) return { 'followUp.assigneeId': new Types.ObjectId(staffId) };
  return {};
};

const VIEW_FILTERS = (now: Date): Record<FollowUpsQuery['view'], Record<string, unknown>> => {
  const { end } = dayBounds(now);
  return {
    today: { 'followUp.status': 'PENDING', 'followUp.dueAt': { $gte: now, $lt: end } },
    overdue: { 'followUp.status': 'PENDING', 'followUp.dueAt': { $lt: now } },
    upcoming: { 'followUp.status': 'PENDING', 'followUp.dueAt': { $gte: end } },
    pending: { 'followUp.status': 'PENDING' },
    completed: { 'followUp.status': 'COMPLETED' },
    cancelled: { 'followUp.status': 'CANCELLED' },
  };
};

/** The follow-up filter for this actor, optionally one client (which they must be able to see). */
const scopedFollowUps = async (actor: CrmActor, q: Pick<FollowUpsQuery, 'staffId' | 'tenantId'>) => {
  const scope: Record<string, unknown> = { followUp: { $type: 'object' }, ...(await followUpScope(actor, q.staffId)) };
  if (q.tenantId) scope.tenantId = (await accessibleClient(actor, q.tenantId))._id;
  return scope;
};

/** How many follow-ups are in each board column, in ONE aggregation. */
const countViews = async (scope: Record<string, unknown>, now: Date) => {
  const { end } = dayBounds(now);
  const [row] = await ClientNote.aggregate<{ today: number; overdue: number; upcoming: number; completed: number }>([
    { $match: { ...scope, 'followUp.status': { $in: ['PENDING', 'COMPLETED'] } } },
    {
      $group: {
        _id: null,
        overdue: { $sum: { $cond: [{ $and: [{ $eq: ['$followUp.status', 'PENDING'] }, { $lt: ['$followUp.dueAt', now] }] }, 1, 0] } },
        today: { $sum: { $cond: [{ $and: [{ $eq: ['$followUp.status', 'PENDING'] }, { $gte: ['$followUp.dueAt', now] }, { $lt: ['$followUp.dueAt', end] }] }, 1, 0] } },
        upcoming: { $sum: { $cond: [{ $and: [{ $eq: ['$followUp.status', 'PENDING'] }, { $gte: ['$followUp.dueAt', end] }] }, 1, 0] } },
        completed: { $sum: { $cond: [{ $eq: ['$followUp.status', 'COMPLETED'] }, 1, 0] } },
      },
    },
  ]);
  return { today: row?.today ?? 0, overdue: row?.overdue ?? 0, upcoming: row?.upcoming ?? 0, completed: row?.completed ?? 0 };
};

/** Board column / table tab counts on their own (GET /crm/follow-ups/counts). */
export const followUpCounts = async (actor: CrmActor, q: Pick<FollowUpsQuery, 'staffId' | 'tenantId'>) => countViews(await scopedFollowUps(actor, q), new Date());

/**
 * One page of a follow-up view (Today, Overdue, Upcoming, Pending, Completed, Cancelled), for
 * infinite scroll: `hasMore` comes from reading one row more than asked (no count query). The
 * per-view counts are added only when asked (includeCounts), in one aggregation.
 */
export const listFollowUps = async (actor: CrmActor, q: FollowUpsQuery) => {
  const now = new Date();
  const scope = await scopedFollowUps(actor, q);
  const filter = { ...scope, ...VIEW_FILTERS(now)[q.view] };
  const closed = q.view === 'completed' || q.view === 'cancelled';
  const [rows, counts] = await Promise.all([
    ClientNote.find(filter)
      .sort(closed ? { 'followUp.closedAt': -1, _id: -1 } : { 'followUp.dueAt': 1, _id: 1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit + 1)
      .populate('followUp.assigneeId', 'name')
      .populate('followUp.closedBy', 'name')
      .lean(),
    q.includeCounts === '1' ? countViews(scope, now) : Promise.resolve(undefined),
  ]);
  const hasMore = rows.length > q.limit;
  const notes = rows.slice(0, q.limit);
  const tenants = await Tenant.find({ _id: { $in: [...new Set(notes.map((n) => n.tenantId.toString()))] } })
    .select('name crm.lastInteractionAt')
    .lean();
  const tenantById = new Map(tenants.map((t) => [t._id.toString(), t]));
  const items = notes.map((n) => {
    const t = tenantById.get(n.tenantId.toString());
    return { ...noteView(n as IClientNote, now), client: { id: n.tenantId.toString(), name: t?.name ?? '—', lastInteractionAt: t?.crm?.lastInteractionAt ?? null } };
  });
  return { items, page: q.page, limit: q.limit, hasMore, counts };
};

// ---------------- dashboards ----------------

/** Pending (not yet due) and overdue follow-ups per assignee. */
const followUpLoad = async (assigneeIds: Types.ObjectId[], now: Date) => {
  const rows = await ClientNote.aggregate<{ _id: Types.ObjectId; pending: number; overdue: number }>([
    { $match: { 'followUp.status': 'PENDING', 'followUp.assigneeId': { $in: assigneeIds } } },
    {
      $group: {
        _id: '$followUp.assigneeId',
        pending: { $sum: { $cond: [{ $gte: ['$followUp.dueAt', now] }, 1, 0] } },
        overdue: { $sum: { $cond: [{ $lt: ['$followUp.dueAt', now] }, 1, 0] } },
      },
    },
  ]);
  return new Map(rows.map((r) => [r._id.toString(), { pending: r.pending, overdue: r.overdue }]));
};

/** Clients assigned per staff member (deleted companies left out). */
export const assignedCounts = async (staffIds: Types.ObjectId[]) => {
  const rows = await Tenant.aggregate<{ _id: Types.ObjectId; count: number }>([
    { $match: { 'crm.assignedStaffId': { $in: staffIds }, ...VISIBLE } },
    { $group: { _id: '$crm.assignedStaffId', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id.toString(), r.count]));
};

/** Per staff member: assigned clients, clients contacted and follow-ups completed since `since`, pending and overdue now. */
export const staffWorkload = async (staffIds: Types.ObjectId[], since: Date, now = new Date()) => {
  const [assigned, contacted, completed, load] = await Promise.all([
    assignedCounts(staffIds),
    ClientNote.aggregate<{ _id: Types.ObjectId; clients: number; interactions: number }>([
      { $match: { authorId: { $in: staffIds }, interactedAt: { $gte: since } } },
      { $group: { _id: '$authorId', tenants: { $addToSet: '$tenantId' }, interactions: { $sum: 1 } } },
      { $project: { clients: { $size: '$tenants' }, interactions: 1 } },
    ]),
    ClientNote.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { 'followUp.status': 'COMPLETED', 'followUp.closedBy': { $in: staffIds }, 'followUp.closedAt': { $gte: since } } },
      { $group: { _id: '$followUp.closedBy', count: { $sum: 1 } } },
    ]),
    followUpLoad(staffIds, now),
  ]);
  const contactedBy = new Map(contacted.map((r) => [r._id.toString(), r]));
  const completedBy = new Map(completed.map((r) => [r._id.toString(), r.count]));
  return (id: Types.ObjectId) => {
    const k = id.toString();
    return {
      assignedClients: assigned.get(k) ?? 0,
      clientsContacted: contactedBy.get(k)?.clients ?? 0,
      interactions: contactedBy.get(k)?.interactions ?? 0,
      completedFollowUps: completedBy.get(k) ?? 0,
      pendingFollowUps: load.get(k)?.pending ?? 0,
      overdueFollowUps: load.get(k)?.overdue ?? 0,
    };
  };
};

const engagement = async (base: Record<string, unknown>, now: Date) => {
  const [total, active, inactive, never] = await Promise.all([
    Tenant.countDocuments(base),
    Tenant.countDocuments({ ...base, ...activityCondition('active', now) }),
    Tenant.countDocuments({ ...base, ...activityCondition('inactive_7', now) }),
    Tenant.countDocuments({ ...base, ...activityCondition('never', now) }),
  ]);
  return { total, active, inactive, neverLoggedIn: never };
};

const brief = (t: Pick<ITenant, '_id' | 'name' | 'lifecycle' | 'activity' | 'crm'>) => ({
  id: t._id.toString(),
  name: t.name,
  lifecycleState: effectiveState(lifecycleOf(t as ITenant)),
  lastActiveAt: t.activity?.lastActiveAt ?? null,
  lastInteractionAt: t.crm?.lastInteractionAt ?? null,
  nextFollowUpAt: t.crm?.nextFollowUpAt ?? null,
});

/** The staff dashboard: a staff member's own clients (a super admin sees every client's figures). */
export const dashboard = async (actor: CrmActor) => {
  const now = new Date();
  const base = { ...VISIBLE, ...ownClients(actor) };
  const scope: Record<string, unknown> = { followUp: { $type: 'object' }, ...(await followUpScope(actor)) };
  const views = VIEW_FILTERS(now);
  const BRIEF = 'name lifecycle activity crm';
  const [clients, dueToday, overdue, recentlyContacted, needsAttention, todayList, overdueList] = await Promise.all([
    engagement(base, now),
    ClientNote.countDocuments({ ...scope, ...views.today }),
    ClientNote.countDocuments({ ...scope, ...views.overdue }),
    Tenant.find({ ...base, 'crm.lastInteractionAt': { $ne: null } }).sort({ 'crm.lastInteractionAt': -1 }).limit(6).select(BRIEF).lean(),
    // Not used in 7+ days (or never), and nobody has spoken to them in that time either.
    Tenant.find({
      ...base,
      'lifecycle.state': { $nin: [...CRM_HIDDEN_STATES, 'DELETION_IN_PROGRESS'] },
      $and: [
        { $or: [{ 'activity.lastActiveAt': null }, { 'activity.lastActiveAt': { $lt: daysAgo(ACTIVE_WINDOW_DAYS, now) } }] },
        { $or: [{ 'crm.lastInteractionAt': null }, { 'crm.lastInteractionAt': { $lt: daysAgo(ACTIVE_WINDOW_DAYS, now) } }] },
      ],
    })
      .sort({ 'activity.lastActiveAt': 1, createdAt: 1 })
      .limit(6)
      .select(BRIEF)
      .lean(),
    listFollowUps(actor, { view: 'today', page: 1, limit: 6, includeCounts: '0' }).then((r) => r.items),
    listFollowUps(actor, { view: 'overdue', page: 1, limit: 6, includeCounts: '0' }).then((r) => r.items),
  ]);
  return {
    activeWindowDays: ACTIVE_WINDOW_DAYS,
    clients,
    followUps: { dueToday, overdue },
    recentlyContacted: recentlyContacted.map((t) => brief(t as ITenant)),
    needsAttention: needsAttention.map((t) => brief(t as ITenant)),
    todayFollowUps: todayList,
    overdueFollowUps: overdueList,
  };
};

/** Super admin sales overview: client engagement, follow-ups and per-staff performance over `days`. */
export const salesOverview = async (days: number) => {
  const now = new Date();
  const since = daysAgo(days, now);
  const views = VIEW_FILTERS(now);
  const withFollowUp: Record<string, unknown> = { followUp: { $type: 'object' } };
  const staff = await User.find({ platformRole: { $type: 'string' } } as Record<string, unknown>).select('name email status platformRole').sort({ name: 1 }).lean();
  const [clients, assigned, dueToday, overdue, noRecentInteraction, workload] = await Promise.all([
    engagement(VISIBLE, now),
    Tenant.countDocuments({ ...VISIBLE, 'crm.assignedStaffId': { $ne: null } }),
    ClientNote.countDocuments({ ...withFollowUp, ...views.today }),
    ClientNote.countDocuments({ ...withFollowUp, ...views.overdue }),
    Tenant.countDocuments({
      'lifecycle.state': { $nin: [...CRM_HIDDEN_STATES, 'DELETION_IN_PROGRESS'] },
      $or: [{ 'crm.lastInteractionAt': null }, { 'crm.lastInteractionAt': { $lt: daysAgo(RECENT_INTERACTION_DAYS, now) } }],
    }),
    staffWorkload(staff.map((s) => s._id), since, now),
  ]);
  return {
    periodDays: days,
    activeWindowDays: ACTIVE_WINDOW_DAYS,
    recentInteractionDays: RECENT_INTERACTION_DAYS,
    staff: { total: staff.length, active: staff.filter((s) => s.status === 'active').length },
    clients: { ...clients, assigned, unassigned: clients.total - assigned, noRecentInteraction },
    followUps: { dueToday, overdue },
    performance: staff.map((s) => ({ staff: { id: s._id.toString(), name: s.name, email: s.email, status: s.status }, ...workload(s._id) })),
  };
};

// ---------------- assignment (super admin, through StaffService) ----------------

/**
 * Assigns clients to a staff member (or unassigns them with null). Pending follow-ups of those
 * clients move to the new person. Each change is audited on the client with the previous person.
 */
export const assignClients = async (tenantIds: string[], staffId: string | null, actor: CrmActor) => {
  let staff: { _id: Types.ObjectId; name: string; status: string } | null = null;
  if (staffId) {
    staff = Types.ObjectId.isValid(staffId) ? await User.findOne({ _id: staffId, platformRole: { $type: 'string' } } as Record<string, unknown>).select('name status').lean() : null;
    if (!staff) throw ApiError.notFound('Staff member not found.');
    if (staff.status !== 'active') throw ApiError.badRequest('This staff member is deactivated. Reactivate them first.', 'STAFF_INACTIVE');
  }
  const ids = [...new Set(tenantIds)].map((id) => new Types.ObjectId(id));
  const tenants = await Tenant.find({ _id: { $in: ids }, ...VISIBLE }).select('crm.assignedStaffId').lean();
  if (tenants.length !== ids.length) throw ApiError.notFound('One or more clients were not found.');
  const target = staff?._id ?? null;
  const changing = tenants.filter((t) => String(t.crm?.assignedStaffId ?? null) !== String(target));
  if (changing.length === 0) return { updated: 0 };
  const changingIds = changing.map((t) => t._id);
  await withTransaction(async (session) => {
    const now = new Date();
    await Tenant.updateMany({ _id: { $in: changingIds } }, { $set: { 'crm.assignedStaffId': target, 'crm.assignedAt': target ? now : null } }, { session });
    await ClientNote.updateMany({ tenantId: { $in: changingIds }, 'followUp.status': 'PENDING' }, { $set: { 'followUp.assigneeId': target } }, { session });
    for (const t of changing) {
      await audit(actor, target ? 'crm.client.assigned' : 'crm.client.unassigned', t._id, { from: t.crm?.assignedStaffId?.toString() ?? null, to: target?.toString() ?? null, staffName: staff?.name ?? null }, session);
    }
  });
  return { updated: changing.length };
};
