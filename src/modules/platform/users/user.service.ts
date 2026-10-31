/**
 * Platform-wide user management for the super admin.
 *
 * A user is one person across all tenants. This service lists users with how many
 * workspaces they belong to, shows their memberships, blocks/unblocks them and sends
 * password-reset links. Other super admins are protected from both. Actions are audited.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { Membership } from '../memberships/membership.model.js';
import { User } from './user.model.js';
import { PasswordResetService } from './passwordReset.service.js';
import { SessionService } from '../sessions/session.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ListUsersQuery } from './user.validation.js';

const assertId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid user id.');
};

export class UserService {
  static async list(q: ListUsersQuery) {
    const filter: Record<string, unknown> = {};
    if (q.search) {
      const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
      filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
    }
    const [users, total] = await Promise.all([
      User.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
      User.countDocuments(filter),
    ]);
    const counts = await Membership.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { userId: { $in: users.map((u) => u._id) }, status: 'active' } },
      { $group: { _id: '$userId', count: { $sum: 1 } } },
    ]);
    const countBy = new Map(counts.map((c) => [c._id.toString(), c.count]));
    const rows = users.map(({ password: _p, sessionVersion: _s, ...u }) => ({
      ...u,
      workspaceCount: countBy.get(u._id.toString()) ?? 0,
    }));
    return { users: rows, total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
  }

  static async detail(id: string) {
    assertId(id);
    const user = await User.findById(id);
    if (!user) throw ApiError.notFound('User not found.');
    const memberships = await Membership.find({ userId: user._id }).populate('tenantId', 'name slug status').lean();
    return { user, memberships };
  }

  static async setStatus(id: string, status: 'active' | 'blocked', actorId: string) {
    assertId(id);
    if (id === actorId) throw ApiError.badRequest('You cannot block your own account.');
    const target = await User.findById(id).select('isSuperAdmin').lean();
    if (!target) throw ApiError.notFound('User not found.');
    // Super Admins can't block each other through the API (only the bootstrap script manages them).
    if (target.isSuperAdmin) throw ApiError.forbidden('Another super admin cannot be blocked here.', 'PROTECTED_SUPER_ADMIN');
    // Bumping sessionVersion and revoking sessions logs a blocked user out of every device at once.
    const user = await User.findByIdAndUpdate(id, { $set: { status }, $inc: { sessionVersion: 1 } }, { returnDocument: 'after' });
    if (!user) throw ApiError.notFound('User not found.');
    if (status === 'blocked') await SessionService.revokeAll(user._id, 'BLOCKED');
    await AuditService.record({ actor: { kind: 'user', id: actorId }, action: status === 'blocked' ? 'platform.user.blocked' : 'platform.user.unblocked', resourceType: 'User', resourceId: id });
    return user;
  }

  /**
   * Sends the user a one-time password-reset link. The super admin never chooses or sees the
   * new password. Refused for other super admins.
   */
  static async sendPasswordReset(id: string, actorId: string): Promise<void> {
    assertId(id);
    const user = await User.findById(id).select('email isSuperAdmin').lean();
    if (!user) throw ApiError.notFound('User not found.');
    if (user.isSuperAdmin && id !== actorId) throw ApiError.forbidden("Another super admin's password cannot be reset here.", 'PROTECTED_SUPER_ADMIN');
    await PasswordResetService.request(user.email, 'super_admin', actorId);
  }
}
