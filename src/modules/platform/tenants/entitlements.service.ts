/**
 * Policy quota and AI credits (tenant.entitlements), enforced on the backend only.
 *
 * - Trial: TRIAL_POLICY_QUOTA policies (50) and TRIAL_AI_CREDITS credits (50), assigned when the
 *   trial starts (tenantLifecycle.service.ts trialEntitlements()).
 * - A policy counts when it is CREATED; deleting it gives nothing back. Only a create that fails
 *   afterwards releases its slot (release()).
 * - consume() is ONE conditional update ("add 1 only if used + 1 <= assigned"), so parallel
 *   requests can never take more than what is left. assigned = null means unlimited (paid plans,
 *   until the pricing phase defines purchased credits).
 * - AI credits: consumeAiCredits() is ready for the AI features; none exist yet.
 * Clients can't change these numbers: no endpoint accepts them; only the server sets them.
 *
 * Unlimited only when `assigned` is STORED as null (a paid plan). A client created before allowances
 * existed (no stored allowances, or source 'none') is never treated as unlimited by accident: if it
 * is on a paid plan it keeps working without a limit (what `npm run tenants:migrate-lifecycle`
 * stores for paid clients); otherwise the action is refused with ENTITLEMENTS_NOT_SET until the
 * migration stores its trial allowances.
 */
import { ClientSession, Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { Tenant } from './tenant.model.js';
import { lifecycleOf } from './tenantLifecycle.service.js';

export type AllowanceKey = 'policies' | 'aiCredits';

const MESSAGES: Record<AllowanceKey, { message: string; code: string }> = {
  policies: { message: 'Your policy limit has been reached. Contact Insuraa to add more policies.', code: 'POLICY_QUOTA_EXCEEDED' },
  aiCredits: { message: 'You have no AI credits left. Contact Insuraa to add more.', code: 'AI_CREDITS_EXHAUSTED' },
};

export class EntitlementService {
  /** Takes `amount` from the allowance, or throws 403 POLICY_QUOTA_EXCEEDED / AI_CREDITS_EXHAUSTED. */
  static async consume(tenantId: Types.ObjectId | string, key: AllowanceKey, amount = 1, session?: ClientSession): Promise<{ used: number; assigned: number | null }> {
    if (!Number.isInteger(amount) || amount < 1) throw ApiError.badRequest('Invalid amount.');
    const assigned = `entitlements.${key}.assigned`;
    const used = `entitlements.${key}.used`;
    const updated = await Tenant.findOneAndUpdate(
      { _id: tenantId, 'entitlements.source': { $in: ['trial', 'subscription'] }, $or: [{ [assigned]: { $type: 'null' } }, { $expr: { $lte: [{ $add: [{ $ifNull: [`$${used}`, 0] }, amount] }, { $ifNull: [`$${assigned}`, 0] }] } }] },
      { $inc: { [used]: amount } },
      { returnDocument: 'after', session, projection: { entitlements: 1 } }
    ).lean();
    if (!updated) {
      const tenant = await Tenant.findById(tenantId).select('entitlements lifecycle status trial infra').session(session ?? null).lean();
      const notSet = tenant && (!tenant.entitlements?.source || tenant.entitlements.source === 'none');
      if (notSet) {
        if (lifecycleOf(tenant).state === 'ACTIVE_PAID') return { used: 0, assigned: null };
        console.warn(`⚠️ Client ${String(tenantId)} has no stored allowances (created before they existed). Run: npm run tenants:migrate-lifecycle`);
        throw ApiError.forbidden("Your company's allowances have not been set up yet. Contact Insuraa support.", 'ENTITLEMENTS_NOT_SET');
      }
      throw ApiError.forbidden(MESSAGES[key].message, MESSAGES[key].code);
    }
    const a = updated.entitlements[key];
    return { used: a.used, assigned: a.assigned };
  }

  /** Gives back what consume() took, ONLY when the action it paid for did not happen. */
  static async release(tenantId: Types.ObjectId | string, key: AllowanceKey, amount = 1, session?: ClientSession): Promise<void> {
    await Tenant.updateOne({ _id: tenantId, [`entitlements.${key}.used`]: { $gte: amount } }, { $inc: { [`entitlements.${key}.used`]: -amount } }, { session });
  }

  /** For the AI features (not built yet): spends credits or refuses. */
  static consumeAiCredits(tenantId: Types.ObjectId | string, amount = 1) {
    return EntitlementService.consume(tenantId, 'aiCredits', amount);
  }
}
