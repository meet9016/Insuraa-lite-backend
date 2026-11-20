/**
 * Customer notifications (Insuraa Customer app, Phase 6).
 *
 * notify(): one in-app notification for a customer (inside that agency's context), deduplicated by
 * dedupeKey, then a push to the customer's app devices when their preferences allow it (customerPush.ts:
 * development outbox only; no real provider configured). Never throws into the business action.
 * ensureReminders(): renewal / expiry reminders for ONE customer, generated when their notifications
 * are read (no background job needed for correctness; the dedupe key makes it idempotent):
 *   renewal_due       active policy ending in <= 30 days (one per policy per threshold 30 / 7 / 1)
 *   policy_expired    ended in the last 7 days
 *   document_expiring vault document whose expiry date is in <= 30 days
 * Texts are localized in the app from `type` + `params`; params hold no sensitive details.
 */
import { Types } from 'mongoose';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { CustomerLink } from '../../platform/customerAccounts/customerLink.model.js';
import { CustomerAccount } from '../../platform/customerAccounts/customerAccount.model.js';
import { pushToAccount } from '../../platform/customerAccounts/customerPush.js';
import { ICustomerNotification, NOTIFICATION_CATEGORY, NotificationType } from './customerRequests.models.js';

const DAY = 86_400_000;
const startOfTodayUtc = () => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

export const notify = async (
  customerId: Types.ObjectId,
  type: NotificationType,
  params: Record<string, string | number> = {},
  entity?: ICustomerNotification['entity'],
  dedupeKey?: string
): Promise<boolean> => {
  try {
    await tenantModels().CustomerNotification.create({ customerId, type, params, entity: entity ?? undefined, dedupeKey: dedupeKey ?? null });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return false; // already notified
    console.warn(`🔔 Notification ${type} could not be saved.`);
    return false;
  }
  try {
    const link = await CustomerLink.findOne({ tenantId: getTenantId(), customerId, status: 'active' }).select('accountId').lean();
    if (!link) return true;
    const account = await CustomerAccount.findById(link.accountId).select('preferredLanguage notificationPrefs status').lean();
    const prefs = account?.notificationPrefs;
    if (!account || account.status !== 'active' || prefs?.push === false || prefs?.[NOTIFICATION_CATEGORY[type]] === false) return true;
    await pushToAccount(link.accountId, account.preferredLanguage, type, params, { type, entityKind: entity?.kind ?? '', entityId: entity?.id?.toString() ?? '', tenantId: String(getTenantId()) });
  } catch {
    console.warn(`🔔 Push for ${type} could not be prepared.`);
  }
  return true;
};

export const ensureReminders = async (customerId: Types.ObjectId) => {
  const { Policy, VaultDocument } = tenantModels();
  const today = startOfTodayUtc();
  const policies = await Policy.find({ customerId, status: 'Active', endDate: { $gte: new Date(today.getTime() - 7 * DAY), $lte: new Date(today.getTime() + 30 * DAY) } })
    .select('type insurer endDate')
    .lean();
  for (const p of policies) {
    const days = Math.round((p.endDate.getTime() - today.getTime()) / DAY);
    const end = p.endDate.toISOString().slice(0, 10);
    if (days < 0) await notify(customerId, 'policy_expired', { policyType: p.type, insurer: p.insurer, endDate: end }, { kind: 'policy', id: p._id }, `expired:${p._id}:${end}`);
    else {
      const threshold = days <= 1 ? 1 : days <= 7 ? 7 : 30;
      await notify(customerId, 'renewal_due', { policyType: p.type, insurer: p.insurer, endDate: end, days }, { kind: 'policy', id: p._id }, `renewal:${p._id}:${end}:${threshold}`);
    }
  }
  const docs = await VaultDocument.find({ ownerCustomerId: customerId, status: 'active', expiryDate: { $gte: today, $lte: new Date(today.getTime() + 30 * DAY) } }).select('category expiryDate').lean();
  for (const d of docs) {
    const exp = d.expiryDate!.toISOString().slice(0, 10);
    await notify(customerId, 'document_expiring', { category: d.category, expiryDate: exp }, { kind: 'document', id: d._id }, `docexp:${d._id}:${exp}`);
  }
};

const shape = (n: ICustomerNotification) => ({
  id: n._id.toString(),
  type: n.type,
  params: n.params ?? {},
  entity: n.entity?.kind ? { kind: n.entity.kind, id: n.entity.id.toString() } : null,
  read: !!n.readAt,
  createdAt: n.createdAt,
});

export const list = async (customerId: Types.ObjectId, q: { unread?: boolean; page: number; limit: number }) => {
  await ensureReminders(customerId);
  const { CustomerNotification } = tenantModels();
  const filter: Record<string, unknown> = { customerId, ...(q.unread ? { readAt: null } : {}) };
  const [rows, total, unread] = await Promise.all([
    CustomerNotification.find(filter).sort({ createdAt: -1, _id: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    CustomerNotification.countDocuments(filter),
    CustomerNotification.countDocuments({ customerId, readAt: null }),
  ]);
  return { items: rows.map(shape), total, unread, page: q.page, limit: q.limit };
};

export const unreadCount = async (customerId: Types.ObjectId) => {
  await ensureReminders(customerId);
  return tenantModels().CustomerNotification.countDocuments({ customerId, readAt: null });
};

export const markRead = async (customerId: Types.ObjectId, id: string) => {
  const r = await tenantModels().CustomerNotification.updateOne({ _id: new Types.ObjectId(id), customerId }, { $set: { readAt: new Date() } });
  return r.matchedCount === 1;
};

export const markAllRead = async (customerId: Types.ObjectId) => (await tenantModels().CustomerNotification.updateMany({ customerId, readAt: null }, { $set: { readAt: new Date() } })).modifiedCount;
