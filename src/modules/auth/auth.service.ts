/**
 * Authentication business logic.
 *
 * - Login: verifies credentials, starts a device session (sessions/session.service.ts) and either
 *   enters the only workspace or asks the user to pick one (10-minute selection token bound to the
 *   session). Access tokens (15 min) are always bound to one tenant and one session.
 * - Switch tenant: re-checks the target membership; the session stays the same.
 * - Refresh: rotates the session's refresh token (cookie) and issues an access token for the tab's
 *   tenant after re-checking the user and the membership; without a tenant it re-runs selection.
 * - Registration completion (company + Admin, then the same provisioning as Super Admin clients), invitation acceptance,
 *   logout (this device), logout everywhere, sessions list/revoke, password change and reset.
 * Identity events are written to the audit log (never passwords or tokens).
 */
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { ApiError } from '../../core/http/apiError.js';
import { generateAccessToken, generateSelectionToken, verifySelectionToken, TokenScope } from '../../core/auth/jwt.js';
import { User, IUser } from '../platform/users/user.model.js';
import { Membership } from '../platform/memberships/membership.model.js';
import { effectivePermissions } from '../platform/memberships/permissions.js';
import { Tenant, ITenant } from '../platform/tenants/tenant.model.js';
import { TenantService } from '../platform/tenants/tenant.service.js';
import { ACCESS_STATES, CLOSED_STATES, LifecycleState, NOT_READY_STATES, assertAccess } from '../platform/tenants/tenantLifecycle.js';
import { currentState } from '../platform/tenants/tenantLifecycle.service.js';
import { SessionService, SessionMeta } from '../platform/sessions/session.service.js';
import { InvitationService, AcceptInput } from '../platform/invitations/invitation.service.js';
import { PasswordResetService } from '../platform/users/passwordReset.service.js';
import { ProvisioningService } from '../platform/atlas/provisioning.service.js';
import { AuditService } from '../platform/audit/audit.service.js';
import { LoginInput, UpdateProfileInput, ChangePasswordInput } from './auth.validation.js';
import { RegistrationService } from '../platform/registrations/registration.service.js';

export interface AuthTokens {
  accessToken: string;
}

export interface Workspace {
  tenantId: string;
  name: string;
  slug: string;
  role: string;
  /** The company's lifecycle state (tenantLifecycle.ts). */
  lifecycleState: LifecycleState;
  workspaceStatus: string;
}

export type EnterResult = { user: IUser; tenant: ReturnType<typeof TenantService.toPublic>; role: string; permissions: string[]; tokens: AuthTokens };

/** Login either lands the user in a tenant, or asks them to pick one. */
export type LoginResult = ({ next: 'app' } & EnterResult) | { next: 'select_tenant'; selectionToken: string; workspaces: Workspace[] };

const INVALID_LOGIN = 'Invalid email or password.';

const audit = (action: string, userId: Types.ObjectId | string, metadata?: Record<string, unknown>, resourceType: 'User' | 'Session' = 'User', resourceId?: string) =>
  AuditService.record({ actor: { kind: 'user', id: userId.toString() }, action, resourceType, resourceId: resourceId ?? userId.toString(), metadata }).catch(() => undefined);

export class AuthService {
  // ---------- helpers ----------

  static async verifyCredentials(email: string, password: string): Promise<IUser> {
    const user = await User.findOne({ email: email.toLowerCase().trim() }).select('+password');
    // Same message for "no user" and "wrong password" so emails can't be probed.
    if (!user || !(await user.comparePassword(password))) {
      if (user) await audit('auth.login.failed', user._id);
      throw ApiError.unauthorized(INVALID_LOGIN);
    }
    if (user.status !== 'active') throw ApiError.forbidden('Your account has been blocked.', 'USER_BLOCKED');
    return user;
  }

  /** The user's companies (closed/deleted ones are hidden), with their lifecycle state. */
  static async listWorkspaces(userId: Types.ObjectId | string): Promise<Workspace[]> {
    const memberships = await Membership.find({ userId, status: 'active' }).populate<{ tenantId: ITenant }>('tenantId', 'name slug lifecycle status trial infra.status').lean();
    return memberships
      .filter((m) => m.tenantId && !CLOSED_STATES.includes(currentState(m.tenantId)))
      .map((m) => ({
        tenantId: m.tenantId._id.toString(),
        name: m.tenantId.name,
        slug: m.tenantId.slug,
        role: m.role,
        lifecycleState: currentState(m.tenantId),
        workspaceStatus: m.tenantId.infra?.status ?? 'LEGACY_SHARED',
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Companies the user can enter now (usable, or still being prepared). */
  private static enterable(workspaces: Workspace[]): Workspace[] {
    return workspaces.filter((w) => [...ACCESS_STATES, ...NOT_READY_STATES].includes(w.lifecycleState));
  }

  /**
   * Refuses a login when none of the user's companies can be entered, with the reason of the
   * first one (e.g. TRIAL_EXPIRED with the contact message). Called before any session exists.
   */
  private static assertSomeEnterable(workspaces: Workspace[]): void {
    if (workspaces.length > 0 && AuthService.enterable(workspaces).length === 0) {
      assertAccess(workspaces[0].lifecycleState, { supportContact: env.SUPPORT_CONTACT });
    }
  }

  static accessToken(user: IUser, scope: TokenScope, sid: string, tenant?: { id: string; role: string }): AuthTokens {
    return { accessToken: generateAccessToken({ sub: user._id.toString(), scope, sv: user.sessionVersion, sid, tid: tenant?.id, role: tenant?.role }) };
  }

  /**
   * The ACTIVE membership and the company, if this user may enter it now; otherwise the error they
   * should see (NOT_A_MEMBER, or the company-wide TRIAL_EXPIRED / ACCOUNT_SUSPENDED / ...). Issues nothing.
   */
  private static async checkEntry(user: IUser, tenantId: string) {
    if (!Types.ObjectId.isValid(tenantId)) throw ApiError.forbidden('You do not have access to this workspace.', 'NOT_A_MEMBER');
    const [membership, tenant] = await Promise.all([Membership.findOne({ userId: user._id, tenantId, status: 'active' }).lean(), Tenant.findById(tenantId).lean()]);
    if (!membership || !tenant || CLOSED_STATES.includes(currentState(tenant))) {
      throw ApiError.forbidden('You do not have access to this workspace.', 'NOT_A_MEMBER');
    }
    // Company-wide: an expired, suspended or closed company can't be entered by any of its users.
    assertAccess(currentState(tenant), { allowNotReady: true, supportContact: env.SUPPORT_CONTACT });
    return { membership, tenant };
  }

  /** Checks the ACTIVE membership and issues an access token bound to that tenant and session. */
  static async enterTenant(user: IUser, tenantId: string, sid: string): Promise<EnterResult> {
    const { membership, tenant } = await AuthService.checkEntry(user, tenantId);
    const tokens = AuthService.accessToken(user, 'tenant', sid, { id: tenant._id.toString(), role: membership.role });
    return {
      user,
      tenant: TenantService.toPublic(tenant),
      role: membership.role,
      permissions: effectivePermissions(membership.role, membership.permissionGrants, membership.permissionDenials),
      tokens,
    };
  }

  /** After a session exists: enter the only workspace or ask to pick one. */
  /** The user's enterable workspaces, or the error a landing would give (NO_WORKSPACE, TRIAL_EXPIRED, ...). */
  private static async checkLanding(user: IUser): Promise<Workspace[]> {
    const all = await AuthService.listWorkspaces(user._id);
    if (all.length === 0) {
      throw ApiError.forbidden(user.isSuperAdmin ? 'Super admins sign in through the admin panel.' : 'You are not part of any workspace yet.', user.isSuperAdmin ? 'USE_ADMIN_PANEL' : 'NO_WORKSPACE');
    }
    AuthService.assertSomeEnterable(all);
    return all;
  }

  private static async landing(user: IUser, sid: string): Promise<LoginResult> {
    const all = await AuthService.checkLanding(user);
    const workspaces = AuthService.enterable(all);
    if (workspaces.length === 1) return { next: 'app', ...(await AuthService.enterTenant(user, workspaces[0].tenantId, sid)) };
    return { next: 'select_tenant', selectionToken: generateSelectionToken(user._id.toString(), user.sessionVersion, sid), workspaces };
  }

  // ---------- client app (tenant) ----------

  static async login(input: LoginInput, meta: SessionMeta): Promise<{ result: LoginResult; refreshToken: string }> {
    const user = await AuthService.verifyCredentials(input.email, input.password);
    const workspaces = await AuthService.listWorkspaces(user._id);
    if (workspaces.length === 0) {
      if (user.isSuperAdmin) throw ApiError.forbidden('Super admins sign in through the admin panel.', 'USE_ADMIN_PANEL');
      throw ApiError.forbidden('You are not part of any workspace yet.', 'NO_WORKSPACE');
    }
    // Every company of this user is expired/suspended: say so, and create no session.
    AuthService.assertSomeEnterable(workspaces);
    const { session, refreshToken } = await SessionService.create(user._id, 'tenant', meta);
    await User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
    await audit('auth.login.succeeded', user._id, { scope: 'tenant' }, 'Session', session._id.toString());
    return { result: await AuthService.landing(user, session._id.toString()), refreshToken };
  }

  /** Second step of login for users who belong to several tenants. */
  static async selectTenant(selectionToken: string, tenantId: string): Promise<EnterResult> {
    let payload;
    try {
      payload = verifySelectionToken(selectionToken);
    } catch {
      throw ApiError.unauthorized('Selection expired. Please log in again.', 'SELECTION_EXPIRED');
    }
    const user = await User.findById(payload.sub);
    if (!user || user.status !== 'active' || user.sessionVersion !== payload.sv || !(await SessionService.isActive(payload.sid, user._id))) {
      throw ApiError.unauthorized('Please log in again.');
    }
    return AuthService.enterTenant(user, tenantId, payload.sid);
  }

  /** Header dropdown: move to another tenant without logging in again (same device session). */
  static async switchTenant(user: IUser, tenantId: string, sid: string): Promise<EnterResult> {
    const result = await AuthService.enterTenant(user, tenantId, sid);
    await audit('auth.tenant.switched', user._id, { tenantId });
    return result;
  }

  /**
   * Finishes a verified registration: creates the company and its Admin (RegistrationService),
   * requests the same 10-step provisioning a Super Admin-created client gets, and signs the Admin
   * in. The app shows "workspace being prepared" until provisioning finishes and the trial starts.
   */
  static async completeRegistration(registrationToken: string, meta: SessionMeta): Promise<{ result: EnterResult; refreshToken: string }> {
    const { user, tenant, registrationId, provisioned } = await RegistrationService.complete(registrationToken);
    if (provisioned) {
      // The company and the completed registration are already saved. If opening the job fails
      // now, the registration still succeeds: the company waits in PROVISIONING (never active) and
      // the lifecycle job requests the same provisioning again (or a Super Admin starts it).
      try {
        await ProvisioningService.requestProvisioning(tenant._id, { kind: 'system', id: `registration:${registrationId.toString()}` });
      } catch (error) {
        console.error(`⚠️ Provisioning request after registration failed for client ${tenant._id.toString()}; it will be retried by the lifecycle job.`);
        await AuditService.record({ actor: { kind: 'system', id: 'registration' }, action: 'provisioning.request_failed', resourceType: 'Tenant', resourceId: tenant._id.toString(), metadata: { code: (error as { code?: string }).code ?? 'UNKNOWN' } }).catch(() => undefined);
      }
    }
    const { session, refreshToken } = await SessionService.create(user._id, 'tenant', meta);
    await User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
    await audit('auth.login.succeeded', user._id, { scope: 'tenant', via: 'registration' }, 'Session', session._id.toString());
    return { result: await AuthService.enterTenant(user, tenant._id.toString(), session._id.toString()), refreshToken };
  }

  /** Accepts an invitation (sign in or create an account) and enters that organization. */
  static async acceptInvitation(input: AcceptInput, meta: SessionMeta): Promise<{ result: EnterResult; refreshToken: string }> {
    const { user, tenantId } = await InvitationService.accept(input);
    const fresh = (await User.findById(user._id))!;
    const { session, refreshToken } = await SessionService.create(fresh._id, 'tenant', meta);
    return { result: await AuthService.enterTenant(fresh, tenantId, session._id.toString()), refreshToken };
  }

  // ---------- shared ----------

  /**
   * Rotates the refresh cookie and returns a new access token. Tenant scope: for `tenantId` (the
   * tab's organization, re-checked) or, without one, the login landing (auto-enter or picker).
   *
   * Order matters for people in several companies: whether this user may enter `tenantId` (or has
   * any company to land in) is checked BEFORE the refresh token is rotated. A refusal (e.g. 402
   * TRIAL_EXPIRED for one expired company) leaves the device's refresh token exactly as it was, so
   * it keeps working for the user's other companies and is never mistaken for a reused (stolen)
   * token. Unknown, revoked and reused tokens still go through rotate() and its theft detection.
   * If the company becomes blocked in the instant between the check and the rotation, the rotated
   * token is still handed back with the error (rotatedRefreshToken), for the same reason.
   */
  static async refresh(cookieToken: string | undefined, scope: TokenScope, tenantId?: string): Promise<{ result: LoginResult | { tokens: AuthTokens }; newRefreshToken: string | null }> {
    if (scope === 'tenant') {
      const current = await SessionService.peek(cookieToken, scope);
      const owner = current ? await User.findById(current.userId) : null;
      if (owner && owner.status === 'active') {
        if (tenantId) await AuthService.checkEntry(owner, tenantId);
        else await AuthService.checkLanding(owner);
      }
    }
    const { session, newToken } = await SessionService.rotate(cookieToken, scope);
    const user = await User.findById(session.userId);
    if (!user || user.status !== 'active') {
      await SessionService.revoke(session._id, session.userId, 'USER_INACTIVE');
      throw ApiError.unauthorized('Session ended. Please log in again.', 'SESSION_REVOKED');
    }
    const sid = session._id.toString();
    if (scope === 'platform') {
      if (!user.isSuperAdmin) throw ApiError.unauthorized('Invalid session.', 'REFRESH_INVALID');
      return { result: { tokens: AuthService.accessToken(user, 'platform', sid) }, newRefreshToken: newToken };
    }
    // Re-check membership: the user may have been removed from the tenant since the last refresh.
    try {
      const result: LoginResult = tenantId ? { next: 'app', ...(await AuthService.enterTenant(user, tenantId, sid)) } : await AuthService.landing(user, sid);
      return { result, newRefreshToken: newToken };
    } catch (error) {
      if (newToken && error instanceof ApiError) Object.assign(error, { rotatedRefreshToken: newToken });
      throw error;
    }
  }

  /** Ends this device's session (from the cookie, or from the access token's session id). */
  static async logout(cookieToken: string | undefined, scope: TokenScope): Promise<void> {
    if (!cookieToken) return;
    // Only a valid, current refresh token can end its session (rotate() checks it), so a
    // forged cookie can't sign someone else out.
    const rotated = await SessionService.rotate(cookieToken, scope).catch(() => null);
    if (rotated) await SessionService.revoke(rotated.session._id, rotated.session.userId, 'LOGOUT');
  }

  /** Invalidates every token on every device. */
  static async logoutEverywhere(userId: Types.ObjectId | string): Promise<void> {
    await User.updateOne({ _id: userId }, { $inc: { sessionVersion: 1 } });
    await SessionService.revokeAll(userId, 'LOGOUT_ALL');
    await audit('auth.logout_everywhere', userId);
  }

  static async updateProfile(userId: Types.ObjectId | string, input: UpdateProfileInput): Promise<IUser> {
    const user = await User.findByIdAndUpdate(userId, { $set: input }, { returnDocument: 'after', runValidators: true });
    if (!user) throw ApiError.notFound('User not found.');
    return user;
  }

  /** Changes the password, signs out other devices, and keeps this session. */
  static async changePassword(userId: Types.ObjectId | string, input: ChangePasswordInput, currentSid: string): Promise<IUser> {
    const user = await User.findById(userId).select('+password');
    if (!user) throw ApiError.notFound('User not found.');
    if (!(await user.comparePassword(input.currentPassword))) {
      throw ApiError.badRequest('Current password does not match.');
    }
    user.password = input.newPassword;
    user.mustChangePassword = false;
    user.sessionVersion += 1;
    await user.save();
    await SessionService.revokeAll(user._id, 'PASSWORD_CHANGED', currentSid);
    await audit('auth.password.changed', user._id);
    return user;
  }

  static requestPasswordReset(email: string) {
    return PasswordResetService.request(email, 'user');
  }

  static resetPassword(token: string, newPassword: string) {
    return PasswordResetService.reset(token, newPassword);
  }

  // ---------- super admin ----------

  static async platformLogin(input: LoginInput, meta: SessionMeta) {
    const user = await AuthService.verifyCredentials(input.email, input.password);
    if (!user.isSuperAdmin) throw ApiError.forbidden('Super admin access required.');
    const { session, refreshToken } = await SessionService.create(user._id, 'platform', meta);
    await User.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
    await audit('auth.login.succeeded', user._id, { scope: 'platform' }, 'Session', session._id.toString());
    return { user, tokens: AuthService.accessToken(user, 'platform', session._id.toString()), refreshToken };
  }
}
