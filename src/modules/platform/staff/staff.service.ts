/**
 * Staff Management: Insuraa's own team (sales executives), for the super admin.
 *
 * A staff member is a platform user with a platformRole (platformRoles.ts). They sign in to the
 * Super Admin panel with the temporary password set here and must choose their own at the first
 * sign-in (mustChangePassword); they never belong to a client company. Deactivating blocks the
 * account and ends every session at once; their clients stay assigned until reassigned (the
 * Super Admin sees that the person is deactivated). Every change is audited on the user.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { User, IUser } from '../users/user.model.js';
import * as SessionService from '../sessions/session.service.js';
import * as AuditService from '../audit/audit.service.js';
import * as CrmService from '../crm/crm.service.js';
import { CrmActor } from '../crm/crm.service.js';
import { daysAgo } from '../crm/clientQuery.js';
import { AssignClientsBody, CreateStaffBody, ListStaffQuery, UpdateStaffBody } from './staff.validation.js';

/** "Clients contacted" and "follow-ups completed" on the staff list cover this many days. */
const LIST_PERIOD_DAYS = 30;
const IS_STAFF: Record<string, unknown> = { platformRole: { $type: 'string' } };

const audit = (actorId: string, action: string, userId: Types.ObjectId, metadata?: Record<string, unknown>) =>
  AuditService.record({ actor: { kind: 'user', id: actorId }, action, resourceType: 'User', resourceId: userId.toString(), metadata });

type StaffDoc = Pick<IUser, 'name' | 'email' | 'phone' | 'platformRole' | 'status' | 'mustChangePassword' | 'lastLoginAt' | 'createdAt'> & { _id: Types.ObjectId };

const view = (u: StaffDoc) => ({
  id: u._id.toString(),
  name: u.name,
  email: u.email,
  phone: u.phone ?? null,
  role: u.platformRole ?? null,
  status: u.status,
  mustChangePassword: !!u.mustChangePassword,
  lastLoginAt: u.lastLoginAt ?? null,
  createdAt: u.createdAt,
});

const findStaff = async (id: string, withPassword = false): Promise<IUser> => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound('Staff member not found.');
  const filter: Record<string, unknown> = { _id: new Types.ObjectId(id), ...IS_STAFF };
  const query = User.findOne(filter);
  const user = await (withPassword ? query.select('+password') : query);
  if (!user) throw ApiError.notFound('Staff member not found.');
  return user;
};

export const list = async (q: ListStaffQuery) => {
  const filter: Record<string, unknown> = { ...IS_STAFF };
  if (q.status) filter.status = q.status;
  if (q.search?.trim()) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }
  const [users, total] = await Promise.all([
    User.find(filter).sort({ status: 1, name: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    User.countDocuments(filter),
  ]);
  const workload = await CrmService.staffWorkload(users.map((u) => u._id), daysAgo(LIST_PERIOD_DAYS));
  return {
    staff: users.map((u) => ({ ...view(u), workload: workload(u._id) })),
    periodDays: LIST_PERIOD_DAYS,
    total,
    page: q.page,
    limit: q.limit,
    totalPages: Math.ceil(total / q.limit),
  };
};

/** Every staff member, for pickers (assign, filters). */
export const options = async () => {
  const users = await User.find(IS_STAFF).select('name email status').sort({ name: 1 }).lean();
  return users.map((u) => ({ id: u._id.toString(), name: u.name, email: u.email, status: u.status }));
};

export const detail = async (id: string) => {
  const user = await findStaff(id);
  const workload = await CrmService.staffWorkload([user._id], daysAgo(LIST_PERIOD_DAYS));
  return { ...view(user), workload: workload(user._id), periodDays: LIST_PERIOD_DAYS };
};

export const create = async (input: CreateStaffBody, actorId: string) => {
  const email = input.email.toLowerCase();
  // One account per email: a client user (or a super admin) cannot also be staff.
  if (await User.exists({ email })) throw ApiError.conflict('An Insuraa account already uses this email. Use a different email for the staff login.', 'EMAIL_IN_USE');
  let user: IUser;
  try {
    // trialUsed: a staff email can never start a free trial either.
    user = await User.create({ name: input.name, email, phone: input.phone || undefined, password: input.password, platformRole: input.role, mustChangePassword: true, trialUsed: true });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw ApiError.conflict('An Insuraa account already uses this email.', 'EMAIL_IN_USE');
    throw error;
  }
  await audit(actorId, 'platform.staff.created', user._id, { role: input.role });
  return view(user);
};

export const update = async (id: string, input: UpdateStaffBody, actorId: string) => {
  const user = await findStaff(id);
  if (input.name !== undefined) user.name = input.name;
  if (input.phone !== undefined) user.phone = input.phone || undefined;
  if (input.role !== undefined) user.platformRole = input.role;
  await user.save();
  await audit(actorId, 'platform.staff.updated', user._id, { fields: Object.keys(input) });
  return view(user);
};

/** Deactivate (blocked: signed out everywhere at once) or reactivate a staff member. */
export const setStatus = async (id: string, status: 'active' | 'blocked', actorId: string) => {
  const user = await findStaff(id);
  const updated = await User.findByIdAndUpdate(user._id, { $set: { status }, $inc: { sessionVersion: 1 } }, { returnDocument: 'after' }).lean();
  if (!updated) throw ApiError.notFound('Staff member not found.');
  if (status === 'blocked') await SessionService.revokeAll(user._id, 'BLOCKED');
  await audit(actorId, status === 'blocked' ? 'platform.staff.deactivated' : 'platform.staff.reactivated', user._id);
  return view(updated);
};

/** A new temporary password (changed by the staff member at the next sign-in); ends their sessions. */
export const setTemporaryPassword = async (id: string, password: string, actorId: string): Promise<void> => {
  const user = await findStaff(id, true);
  user.password = password;
  user.mustChangePassword = true;
  user.sessionVersion += 1;
  await user.save();
  await SessionService.revokeAll(user._id, 'PASSWORD_RESET');
  await audit(actorId, 'platform.staff.password_set', user._id);
};

export const assign = (input: AssignClientsBody, actor: CrmActor) => CrmService.assignClients(input.tenantIds, input.staffId, actor);
