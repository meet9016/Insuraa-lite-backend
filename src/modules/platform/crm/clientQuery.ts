/**
 * Client list filters, sorts and time windows for the CRM, shared by the Super Admin Clients list
 * (TenantService.list) and the staff's My clients list (CrmService.listClients), so both mean the
 * same thing by "inactive 15 days" or "follow-up overdue".
 *
 * Times are stored in UTC. "Today" (follow-ups due today) is the business day in
 * BUSINESS_TIMEZONE (India), the same day the sales team works in; the panels show every time in
 * the viewer's own time zone.
 */
import { Types } from 'mongoose';
import { escapeRegex } from '../../../core/validation/common.js';
import { User } from '../users/user.model.js';
import { Tenant } from '../tenants/tenant.model.js';
import { Subscription } from '../billing/subscription.model.js';
import { ACCESS_STATES, TRIAL_OVER_STATES } from '../tenants/tenantLifecycle.js';
import { ClientListFilters } from './crm.validation.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const BUSINESS_TIMEZONE = 'Asia/Kolkata';
/** "Active" client = a user of the company used Insuraa within this many days. */
export const ACTIVE_WINDOW_DAYS = 7;
/** "No recent interaction" = nothing recorded by Insuraa within this many days. */
export const RECENT_INTERACTION_DAYS = 30;
/** Clients left out of the CRM entirely (tombstones of deleted companies). */
export const CRM_HIDDEN_STATES = ['DELETED'] as const;

const offsetMs = (at: Date, timeZone: string): number => {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = name.match(/GMT([+-])(\d{2}):(\d{2})/);
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000 : 0;
};

/** Start (inclusive) and end (exclusive) of the business day containing `now`, as UTC instants. */
export const dayBounds = (now = new Date(), timeZone = BUSINESS_TIMEZONE): { start: Date; end: Date } => {
  const offset = offsetMs(now, timeZone);
  const start = Math.floor((now.getTime() + offset) / DAY_MS) * DAY_MS - offset;
  return { start: new Date(start), end: new Date(start + DAY_MS) };
};

export const daysAgo = (days: number, now = new Date()) => new Date(now.getTime() - days * DAY_MS);

/** Mongo conditions on tenant.activity.lastActiveAt for each activity filter. */
export const activityCondition = (activity: NonNullable<ClientListFilters['activity']>, now = new Date()): Record<string, unknown> => {
  switch (activity) {
    case 'never':
      return { 'activity.lastActiveAt': null, 'activity.lastLoginAt': null };
    case 'active':
      return { 'activity.lastActiveAt': { $gte: daysAgo(ACTIVE_WINDOW_DAYS, now) } };
    default:
      return { 'activity.lastActiveAt': { $lt: daysAgo(Number(activity.split('_')[1]), now) } };
  }
};

/**
 * The tenant filter for the list. `scope.staffId` (a staff member's own list) always wins over
 * the staffId filter, so a staff member can never widen their list.
 */
export const clientFilter = async (q: ClientListFilters, scope: { staffId?: Types.ObjectId; hideClosed?: boolean } = {}, now = new Date()): Promise<Record<string, unknown>> => {
  const and: Record<string, unknown>[] = [];
  if (scope.hideClosed) and.push({ 'lifecycle.state': { $nin: CRM_HIDDEN_STATES } });
  if (scope.staffId) and.push({ 'crm.assignedStaffId': scope.staffId });
  else if (q.staffId === 'unassigned') and.push({ 'crm.assignedStaffId': null });
  else if (q.staffId) and.push({ 'crm.assignedStaffId': new Types.ObjectId(q.staffId) });

  if (q.state) and.push({ 'lifecycle.state': q.state });
  if (q.account === 'active') and.push({ 'lifecycle.state': { $in: ACCESS_STATES } });
  if (q.account === 'inactive') and.push({ 'lifecycle.state': { $nin: ACCESS_STATES } });
  if (q.billing === 'trial') and.push({ 'lifecycle.state': { $in: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING'] } });
  if (q.billing === 'paid') and.push({ 'lifecycle.state': 'ACTIVE_PAID' });
  if (q.billing === 'expired') and.push({ 'lifecycle.state': { $in: TRIAL_OVER_STATES } });
  if (q.activity) and.push(activityCondition(q.activity, now));

  if (q.followUp) {
    const { end } = dayBounds(now);
    if (q.followUp === 'overdue') and.push({ 'crm.nextFollowUpAt': { $lt: now } });
    if (q.followUp === 'due_today') and.push({ 'crm.nextFollowUpAt': { $gte: now, $lt: end } });
    if (q.followUp === 'scheduled') and.push({ 'crm.nextFollowUpAt': { $ne: null } });
    if (q.followUp === 'none') and.push({ 'crm.nextFollowUpAt': null });
  }

  if (q.search?.trim()) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    // Owner's name or email too (a bounded lookup in the platform users).
    const owners = await User.find({ $or: [{ email: rx }, { name: rx }] }).select('_id').limit(200).lean();
    and.push({ $or: [{ name: rx }, { slug: rx }, { 'contact.phone': rx }, ...(owners.length ? [{ ownerUserId: { $in: owners.map((o) => o._id) } }] : [])] });
  }
  return and.length ? { $and: and } : {};
};

/** Never-active clients sort as "least active"; clients without a follow-up go last. */
const FAR_FUTURE = new Date(8.64e15);
const SORTS: Record<ClientListFilters['sort'], Record<string, 1 | -1>> = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  recently_active: { _lastActive: -1, _id: -1 },
  least_active: { _lastActive: 1, _id: 1 },
  next_follow_up: { _nextFollowUp: 1, _id: 1 },
};

/**
 * One page of matching tenant ids, in list order, plus the total. The caller loads and shapes
 * the documents (ids first keeps the sort keys out of the documents and the populate simple).
 */
export const pageOfClientIds = async (filter: Record<string, unknown>, q: Pick<ClientListFilters, 'page' | 'limit'> & { sort?: ClientListFilters['sort'] }) => {
  const [rows, total] = await Promise.all([
    Tenant.aggregate<{ _id: Types.ObjectId }>([
      { $match: filter },
      {
        $addFields: {
          _lastActive: { $ifNull: ['$activity.lastActiveAt', new Date(0)] },
          _nextFollowUp: { $ifNull: ['$crm.nextFollowUpAt', FAR_FUTURE] },
        },
      },
      { $sort: SORTS[q.sort ?? 'newest'] ?? SORTS.newest },
      { $skip: (q.page - 1) * q.limit },
      { $limit: q.limit },
      { $project: { _id: 1 } },
    ]),
    Tenant.countDocuments(filter),
  ]);
  return { ids: rows.map((r) => r._id), total, totalPages: Math.ceil(total / q.limit) };
};

/** The assigned staff member and current subscription of each listed client (two batched reads). */
export const loadClientExtras = async (tenants: { crm?: { assignedStaffId?: Types.ObjectId | null } | null; currentSubscriptionId?: Types.ObjectId | null }[]) => {
  const staffIds = [...new Set(tenants.map((t) => t.crm?.assignedStaffId?.toString()).filter((x): x is string => !!x))];
  const subIds = tenants.map((t) => t.currentSubscriptionId).filter((x): x is Types.ObjectId => !!x);
  const [staff, subs] = await Promise.all([
    staffIds.length ? User.find({ _id: { $in: staffIds } }).select('name email status').lean() : [],
    subIds.length ? Subscription.find({ _id: { $in: subIds } }).select('status currentPeriodEnd planSnapshot.name').lean() : [],
  ]);
  const staffById = new Map(staff.map((s) => [s._id.toString(), { id: s._id.toString(), name: s.name, email: s.email, status: s.status }]));
  const subById = new Map(subs.map((s) => [s._id.toString(), { status: s.status, currentPeriodEnd: s.currentPeriodEnd ?? null, planName: s.planSnapshot?.name ?? null }]));
  return {
    staffOf: (t: (typeof tenants)[number]) => (t.crm?.assignedStaffId ? staffById.get(t.crm.assignedStaffId.toString()) ?? null : null),
    subscriptionOf: (t: (typeof tenants)[number]) => (t.currentSubscriptionId ? subById.get(t.currentSubscriptionId.toString()) ?? null : null),
  };
};
