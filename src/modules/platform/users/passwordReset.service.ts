/**
 * Self-service password reset, also used when a Super Admin resets someone's password.
 *
 * request(): always answers the same way (no account enumeration). If the email belongs to an
 * active account, a one-time 1-hour token is created and emailed as a link to the right frontend.
 * Only its hash is stored. reset(): claims the token atomically, sets the new password chosen by
 * the user, clears mustChangePassword, and signs the user out of every device.
 * Nobody but the account owner ever chooses or sees the new password.
 */
import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { EmailService } from '../email/email.service.js';
import { AuditService } from '../audit/audit.service.js';
import { SessionService } from '../sessions/session.service.js';
import { User } from './user.model.js';
import { PasswordReset } from './passwordReset.model.js';

const TTL_MS = 60 * 60 * 1000;
const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

export class PasswordResetService {
  /** Sends a reset link if the account exists and is active. Never reveals which. */
  static async request(email: string, requestedBy: 'user' | 'super_admin' = 'user', actorId?: string): Promise<void> {
    const user = await User.findOne({ email: email.toLowerCase().trim() }).select('_id email status isSuperAdmin').lean();
    if (!user || user.status !== 'active') return;
    const token = crypto.randomBytes(32).toString('base64url');
    await PasswordReset.create({ userId: user._id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + TTL_MS), requestedBy });
    const base = (user.isSuperAdmin ? env.SUPERADMIN_CLIENT_URL : env.CLIENT_URL).replace(/\/+$/, '');
    await EmailService.send({
      template: 'password_reset',
      to: user.email,
      data: { link: `${base}/reset-password?token=${encodeURIComponent(token)}` },
      related: { type: 'User', id: user._id.toString() },
    });
    await AuditService.record({
      actor: requestedBy === 'super_admin' ? { kind: 'user', id: actorId ?? null } : { kind: 'system', id: 'password-reset' },
      action: 'auth.password.reset_requested',
      resourceType: 'User',
      resourceId: user._id.toString(),
      metadata: { requestedBy },
    });
  }

  static async reset(token: string, newPassword: string): Promise<void> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) throw ApiError.badRequest('This reset link is invalid or has expired.');
    const claimed = await PasswordReset.findOneAndUpdate(
      { tokenHash: hashToken(token), usedAt: null, expiresAt: { $gt: new Date() } },
      { $set: { usedAt: new Date() } },
      { returnDocument: 'after' }
    ).lean();
    if (!claimed) throw ApiError.badRequest('This reset link is invalid or has expired.');
    const user = await User.findById(claimed.userId).select('+password');
    if (!user || user.status !== 'active') throw ApiError.badRequest('This reset link is invalid or has expired.');
    user.password = newPassword;
    user.mustChangePassword = false;
    user.sessionVersion += 1;
    await user.save();
    await SessionService.revokeAll(user._id, 'PASSWORD_RESET');
    // Other outstanding reset links for this user stop working too.
    await PasswordReset.updateMany({ userId: user._id, usedAt: null }, { $set: { usedAt: new Date() } });
    await AuditService.record({
      actor: { kind: 'user', id: user._id.toString() },
      action: 'auth.password.reset_completed',
      resourceType: 'User',
      resourceId: user._id.toString(),
    });
  }
}
