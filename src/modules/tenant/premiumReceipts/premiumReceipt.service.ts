/**
 * Premium receipts and what is still to be paid, for the current tenant.
 *
 * - The due dates and amounts come from the policy (premiumSchedule); receipts are matched by due date.
 * - Tracking starts at the first due date a receipt was recorded for. Older due dates are "Not recorded"
 *   and never count as outstanding: agencies start using receipts with years of unrecorded payments
 *   behind them, and those are not debts.
 * - Outstanding = tracked due dates up to today, less what was received for them.
 * - Reading follows the policy (agents: their own). Recording needs policies.update; voiding a receipt
 *   is for the person who recorded it, or an admin.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { hasRoleAtLeast, TenantRoleType } from '../../platform/memberships/roles.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { findAccessiblePolicy, policyScope } from '../policies/policyAccess.js';
import { accessibleCustomer } from '../customers/customerRecords.js';
import { DAY, premiumSchedule, startOfToday } from '../renewals/renewal.rules.js';
import { IPolicy } from '../policies/policy.model.js';
import { IPremiumReceipt } from './premiumReceipt.model.js';
import { RecordReceiptInput } from './premiumReceipt.validation.js';

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const FIELDS = 'policyNumber customerId type insurer status startDate endDate premiumPaise premiumFrequency premiumTermYears premiumEndDate payInInstalments';
export type DueStatus = 'Paid' | 'Part paid' | 'Due' | 'Overdue' | 'Not recorded';
type LedgerPolicy = Pick<IPolicy, '_id' | 'type' | 'status' | 'startDate' | 'endDate' | 'premiumPaise' | 'premiumFrequency' | 'premiumTermYears' | 'premiumEndDate' | 'payInInstalments'>;

/** Every due date of a policy up to a year ahead, with what was received for it. */
export const ledger = (policy: LedgerPolicy, receipts: Pick<IPremiumReceipt, 'dueDate' | 'amountPaise' | 'voidedAt'>[], today = startOfToday()) => {
  const active = receipts.filter((r) => !r.voidedAt);
  const paid = new Map<string, number>();
  for (const r of active) paid.set(dayOf(r.dueDate), (paid.get(dayOf(r.dueDate)) ?? 0) + r.amountPaise);
  const trackedFrom = active.length ? Math.min(...active.map((r) => r.dueDate.getTime())) : null;
  const dues = premiumSchedule(policy, new Date(today.getTime() + 366 * DAY)).map((d) => {
    const got = paid.get(dayOf(d.date)) ?? 0;
    const tracked = trackedFrom !== null && d.date.getTime() >= trackedFrom;
    const status: DueStatus = got >= d.amountPaise && d.amountPaise > 0 ? 'Paid' : got > 0 ? 'Part paid' : d.date > today ? 'Due' : !tracked ? 'Not recorded' : d.date < today ? 'Overdue' : 'Due';
    return { date: d.date, amountPaise: d.amountPaise, paidPaise: got, outstandingPaise: tracked && d.date <= today ? Math.max(0, d.amountPaise - got) : 0, status };
  });
  return { tracked: trackedFrom !== null, dues, outstandingPaise: dues.reduce((n, d) => n + d.outstandingPaise, 0), receivedPaise: active.reduce((n, r) => n + r.amountPaise, 0) };
};

const present = async (rows: IPremiumReceipt[]) => {
  const withUsers = await attachUsers(rows.map((r) => ({ ...r })), ['createdBy', 'voidedBy']);
  return withUsers.map((r) => ({ _id: r._id.toString(), policyId: r.policyId.toString(), dueDate: r.dueDate, amountPaise: r.amountPaise, paidOn: r.paidOn, mode: r.mode, reference: r.reference ?? null, note: r.note ?? null, createdBy: r.createdBy, createdAt: r.createdAt, voidedAt: r.voidedAt ?? null, voidedBy: r.voidedBy ?? null, voidReason: r.voidReason ?? null }));
};

export const ofPolicy = async (id: string) => {
  const policy = await findAccessiblePolicy(id, FIELDS);
  const receipts = (await tenantModels().PremiumReceipt.find({ policyId: policy._id }).sort({ paidOn: -1, _id: -1 }).lean()) as IPremiumReceipt[];
  return { ...ledger(policy, receipts), receipts: await present(receipts) };
};

/** One customer's premium, policy by policy (only the policies the member may see). */
export const ofCustomer = async (customerId: string) => {
  const customer = await accessibleCustomer(customerId);
  const { Policy, PremiumReceipt } = tenantModels();
  const policies = await Policy.find({ ...policyScope(), customerId: customer._id, status: { $ne: 'Draft' } }).select(FIELDS).lean();
  const receipts = (await PremiumReceipt.find({ policyId: { $in: policies.map((p) => p._id) } }).sort({ paidOn: -1, _id: -1 }).lean()) as IPremiumReceipt[];
  const rows = policies.map((p) => {
    const { tracked, outstandingPaise, receivedPaise, dues } = ledger(p, receipts.filter((r) => r.policyId.equals(p._id)));
    const today = startOfToday();
    return { policyId: p._id.toString(), policyNumber: p.policyNumber, tracked, outstandingPaise, receivedPaise, nextDue: dues.find((d) => d.date >= today && d.status !== 'Paid') ?? null };
  });
  const number = new Map(policies.map((p) => [p._id.toString(), p.policyNumber]));
  return {
    tracked: rows.some((r) => r.tracked),
    outstandingPaise: rows.reduce((n, r) => n + r.outstandingPaise, 0),
    receivedPaise: rows.reduce((n, r) => n + r.receivedPaise, 0),
    policies: rows,
    receipts: (await present(receipts)).map((r) => ({ ...r, policyNumber: number.get(r.policyId) ?? '' })),
  };
};

const audit = (actorId: Types.ObjectId, action: 'recorded' | 'voided', policyId: Types.ObjectId, r: Pick<IPremiumReceipt, '_id' | 'amountPaise'>) =>
  AuditService.record({ actor: { kind: 'user', id: actorId.toString() }, action: `tenant.policy.receipt_${action}`, resourceType: 'Policy', resourceId: policyId.toString(), metadata: { tenantId: getTenantId()?.toString(), receiptId: r._id.toString(), amountPaise: r.amountPaise } });

export const record = async (id: string, input: RecordReceiptInput, actorId: Types.ObjectId) => {
  const policy = await findAccessiblePolicy(id, FIELDS);
  const { PremiumReceipt } = tenantModels();
  // The same form sent twice: the first one counts, the answer is the same.
  const earlier = await PremiumReceipt.findOne({ requestId: input.requestId }).lean();
  if (earlier) {
    if (!earlier.policyId.equals(policy._id)) throw ApiError.conflict('This receipt was already recorded.', 'DUPLICATE');
    return ofPolicy(id);
  }
  const paidOn = new Date(input.paidOn);
  // A day of slack: it is already tomorrow in India while the server's UTC day is still today.
  if (paidOn.getTime() > startOfToday().getTime() + DAY) throw ApiError.badRequest('The payment date is in the future.', 'PAID_IN_FUTURE');
  if (!premiumSchedule(policy, new Date(startOfToday().getTime() + 366 * DAY)).some((d) => dayOf(d.date) === input.dueDate)) {
    throw ApiError.badRequest("That is not one of this policy's premium dates.", 'NOT_A_DUE_DATE');
  }
  try {
    const doc = await PremiumReceipt.create({ policyId: policy._id, dueDate: new Date(input.dueDate), amountPaise: input.amountPaise, paidOn, mode: input.mode, reference: input.reference || null, note: input.note || null, requestId: input.requestId, createdBy: actorId });
    await audit(actorId, 'recorded', policy._id, doc);
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  return ofPolicy(id);
};

export const voidReceipt = async (id: string, receiptId: string, reason: string, actor: { userId: Types.ObjectId; role: TenantRoleType }) => {
  const policy = await findAccessiblePolicy(id, '_id');
  const { PremiumReceipt } = tenantModels();
  const receipt = await PremiumReceipt.findOne({ _id: new Types.ObjectId(receiptId), policyId: policy._id }).lean();
  if (!receipt) throw ApiError.notFound('Receipt not found');
  if (!receipt.createdBy.equals(actor.userId) && !hasRoleAtLeast(actor.role, 'admin')) throw ApiError.forbidden('Only the person who recorded a receipt, or an admin, can void it.', 'RECEIPT_NOT_YOURS');
  const done = await PremiumReceipt.updateOne({ _id: receipt._id, voidedAt: null }, { $set: { voidedAt: new Date(), voidedBy: actor.userId, voidReason: reason } });
  if (!done.modifiedCount) throw ApiError.conflict('This receipt was already voided.', 'RECEIPT_VOIDED');
  await audit(actor.userId, 'voided', policy._id, receipt);
  return ofPolicy(id);
};
