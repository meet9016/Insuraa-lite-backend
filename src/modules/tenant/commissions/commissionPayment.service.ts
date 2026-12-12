/**
 * Commission payments for the current tenant: receipts from insurers and payouts to agents, and how
 * they are allocated to policy commissions.
 *
 * - A payment can be saved with no allocation; what isn't allocated stays visible as unallocated.
 * - Every allocation runs in ONE transaction on the tenant's own database: the payment's allocated
 *   amount, the commission's balance and the allocation record change together, each with a
 *   condition that refuses more than the payment or the balance holds.
 * - Only Approved, not-on-hold commissions can be settled. A receipt only settles commissions of its
 *   insurer, a payout only the share of its own agent. A receipt never pays an agent.
 * - A repeated request (same idempotency key) returns the first result and moves no money.
 * - Corrections are reversals: nothing is edited or deleted, and history stays.
 * - Agents see only payouts made to them, never receipts.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { ClientSession, Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { indiaDay } from '../../../core/http/csv.js';
import { getContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { escapeRegex } from '../../../core/validation/common.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { assertObjectId, currentAgentId } from '../policies/policyAccess.js';
import { getDocumentStore } from '../policies/policyDocuments.js';
import { queueForDrive } from '../../platform/storage/driveDocuments.js';
import { prepareStored } from '../../platform/storage/documentStorage.js';
import { documentEtag } from '../../platform/storage/documentDelivery.js';
import { assertCleanUpload } from '../vault/vault.storage.js';
import { agentRefs } from '../agents/agent.directory.js';
import { ICommission } from './commission.model.js';
import { agencyExpected, agentPayable, agencyExpectedExpr, agencyReceivedExpr, agentPaidExpr, agentPayableExpr, ledgerOf } from './commission.ledger.js';
import { ICommissionAllocation, ICommissionPayment, PaymentDirection } from './commissionPayment.model.js';
import { AllocateInput, CreatePaymentInput, EligibleQuery, ListPaymentsQuery, PaymentFilters } from './commission.validation.js';

const DAY_MS = 86_400_000;
const sameName = (a?: string | null, b?: string | null) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/** A transaction on THIS tenant's connection (a tenant may have its own database server). */
export const inTenantTransaction = async <T>(fn: (session: ClientSession) => Promise<T>): Promise<T> => {
  const session = await tenantModels().Commission.db.startSession();
  try {
    let out!: T;
    await session.withTransaction(async () => {
      out = await fn(session);
    });
    return out;
  } finally {
    await session.endSession();
  }
};

const audit = (actorId: Types.ObjectId, action: string, id: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({
    actor: { kind: 'user', id: actorId.toString() },
    action: `tenant.commission_payment.${action}`,
    resourceType: 'CommissionPayment',
    resourceId: id.toString(),
    metadata: { tenantId: getContext()?.tenantId?.toString(), ...metadata },
  });

export const paymentStatus = (p: Pick<ICommissionPayment, 'state' | 'amountPaise' | 'allocatedPaise'>) =>
  p.state === 'Reversed' ? 'Reversed' : !p.allocatedPaise ? 'Unallocated' : p.allocatedPaise < p.amountPaise ? 'Partially Allocated' : 'Fully Allocated';

const presentPayments = async (rows: ICommissionPayment[]) => {
  const agents = await agentRefs(rows.map((r) => r.agentId));
  const withUsers = await attachUsers(rows.map((r) => ({ ...r })), ['createdBy', 'reversedBy']);
  return withUsers.map((r) => {
    const { idempotencyKey: _key, ...rest } = r;
    return {
      ...rest,
      agent: r.agentId ? (agents.get(r.agentId.toString()) ?? null) : null,
      party: r.direction === 'incoming' ? r.insurerName : (r.agentId ? (agents.get(r.agentId.toString())?.name ?? 'Agent') : 'Agent'),
      unallocatedPaise: r.state === 'Reversed' ? 0 : r.amountPaise - r.allocatedPaise,
      paymentStatus: paymentStatus(r),
    };
  });
};

/** Agents: only payouts made to them. */
const paymentScope = (): Record<string, unknown> => {
  const agentId = currentAgentId();
  return agentId ? { direction: 'outgoing', agentId } : {};
};

const paymentFilter = (q: PaymentFilters): Record<string, unknown> => {
  const f: Record<string, unknown> = {};
  if (q.direction) f.direction = q.direction;
  if (q.insuranceCompanyId) f.insuranceCompanyId = new Types.ObjectId(q.insuranceCompanyId);
  if (q.agentId) f.agentId = new Types.ObjectId(q.agentId);
  if (q.from || q.to) f.paymentDate = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { $lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + DAY_MS) } : {}) };
  if (q.search?.trim()) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    f.$or = [{ reference: rx }, { transactionRef: rx }, { bankRef: rx }, { insurerName: rx }];
  }
  if (q.paymentStatus === 'Reversed') f.state = 'Reversed';
  else if (q.paymentStatus) {
    f.state = 'Active';
    if (q.paymentStatus === 'Unallocated') f.allocatedPaise = 0;
    else f.$expr = q.paymentStatus === 'Fully Allocated' ? { $gte: ['$allocatedPaise', '$amountPaise'] } : { $and: [{ $gt: ['$allocatedPaise', 0] }, { $lt: ['$allocatedPaise', '$amountPaise'] }] };
  }
  return { ...f, ...paymentScope() };
};

export const list = async (q: ListPaymentsQuery) => {
  const { CommissionPayment } = tenantModels();
  const filter = paymentFilter(q);
  const [rows, total] = await Promise.all([
    CommissionPayment.find(filter).select('-history').sort({ paymentDate: -1, createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    CommissionPayment.countDocuments(filter),
  ]);
  return { payments: await presentPayments(rows as ICommissionPayment[]), total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
};

export const get = async (id: string) => {
  assertObjectId(id, 'payment');
  const { CommissionPayment, CommissionAllocation } = tenantModels();
  const row = await CommissionPayment.findOne({ _id: new Types.ObjectId(id), ...paymentScope() }).lean();
  if (!row) throw ApiError.notFound('Payment not found');
  const [payment] = await presentPayments([row as ICommissionPayment]);
  const allocations = await CommissionAllocation.find({ paymentId: row._id }).sort({ createdAt: 1 }).lean();
  const history = await attachUsers((row.history ?? []).map((h) => ({ ...h })).reverse(), ['by']);
  return { ...payment, history, allocations: await attachUsers(allocations.map((a) => ({ ...a })), ['createdBy', 'reversedBy']) };
};

/** Commissions this payment could settle, with their balances. */
export const eligible = async (q: EligibleQuery) => {
  const { Commission } = tenantModels();
  const filter: Record<string, unknown> = { status: 'Approved', isOpen: true, onHold: { $ne: true } };
  if (q.direction === 'incoming') {
    if (!q.insuranceCompanyId) throw ApiError.badRequest('Choose the insurance company.');
    const company = await tenantModels().InsuranceCompany.findById(q.insuranceCompanyId).select('name').lean();
    if (!company) throw ApiError.badRequest('Insurance company not found.', 'INSURER_NOT_FOUND');
    filter.$or = [{ insuranceCompanyId: company._id }, { insuranceCompanyId: null, insurer: new RegExp(`^${escapeRegex(company.name.trim())}$`, 'i') }];
    filter.$expr = { $lt: [agencyReceivedExpr, agencyExpectedExpr] };
  } else {
    if (!q.agentId) throw ApiError.badRequest('Choose the agent.');
    filter.agentId = new Types.ObjectId(q.agentId);
    filter.distribution = 'shared';
    filter.$expr = { $lt: [agentPaidExpr, agentPayableExpr] };
  }
  if (q.search?.trim()) filter.policyNumber = new RegExp(escapeRegex(q.search.trim()), 'i');
  const rows = (await Commission.find(filter).select('-history -adjustments').sort({ createdAt: 1 }).limit(200).lean()) as ICommission[];
  const customers = await customerNames(rows);
  return rows.map((c) => {
    const l = ledgerOf(c);
    const side = q.direction === 'incoming' ? { expectedPaise: l.agency.expectedPaise, settledPaise: l.agency.receivedPaise, remainingPaise: l.agency.outstandingPaise } : { expectedPaise: l.agent!.payablePaise, settledPaise: l.agent!.paidPaise, remainingPaise: l.agent!.outstandingPaise };
    return { commissionId: c._id, policyId: c.policyId, policyNumber: c.policyNumber, customer: customers.get(c.policyId.toString()) ?? null, product: c.product, insurer: c.insurer, ...side };
  });
};

export const customerNames = async (rows: Pick<ICommission, 'policyId'>[]) => {
  const { Policy, Customer } = tenantModels();
  const policies = await Policy.find({ _id: { $in: rows.map((r) => r.policyId) } }).select('customerId').lean();
  const people = await Customer.find({ _id: { $in: policies.map((p) => p.customerId) } }).select('name').lean();
  const nameOf = new Map(people.map((c) => [c._id.toString(), c.name]));
  return new Map(policies.map((p) => [p._id.toString(), nameOf.get(p.customerId.toString()) ?? null]));
};

/** Applies allocations inside the caller's transaction. Every failure aborts all of it. */
const applyAllocations = async (session: ClientSession, payment: ICommissionPayment, items: AllocateInput['allocations'], actorId: Types.ObjectId, batchKey: string) => {
  const { Commission, CommissionPayment, CommissionAllocation } = tenantModels();
  if (new Set(items.map((i) => i.commissionId)).size !== items.length) throw ApiError.badRequest('A policy is listed twice in this allocation.', 'DUPLICATE_ALLOCATION');
  if (payment.state !== 'Active') throw ApiError.conflict('This payment was reversed.', 'PAYMENT_REVERSED');
  const total = items.reduce((n, i) => n + i.amountPaise, 0);
  const taken = await CommissionPayment.updateOne(
    { _id: payment._id, state: 'Active', $expr: { $lte: [{ $add: ['$allocatedPaise', total] }, '$amountPaise'] } },
    { $inc: { allocatedPaise: total }, $push: { history: { at: new Date(), by: actorId, action: 'allocated', from: null, to: String(total) } } },
    { session }
  );
  if (taken.modifiedCount !== 1) throw ApiError.badRequest('You can’t allocate more than the payment’s unallocated amount.', 'OVER_PAYMENT');

  const incoming = payment.direction === 'incoming';
  const docs: Partial<ICommissionAllocation>[] = [];
  for (const item of items) {
    const c = (await Commission.findById(item.commissionId).session(session).lean()) as ICommission | null;
    if (!c) throw ApiError.badRequest('A commission in this allocation was not found.', 'COMMISSION_NOT_FOUND');
    if (c.status !== 'Approved') throw ApiError.badRequest(`The commission on policy ${c.policyNumber} must be approved before it can be settled.`, 'COMMISSION_NOT_APPROVED');
    if (c.onHold) throw ApiError.badRequest(`The commission on policy ${c.policyNumber} is on hold.`, 'COMMISSION_ON_HOLD');
    if (incoming) {
      const match = c.insuranceCompanyId ? c.insuranceCompanyId.equals(payment.insuranceCompanyId!) : sameName(c.insurer, payment.insurerName);
      if (!match) throw ApiError.badRequest(`Policy ${c.policyNumber} is with a different insurer.`, 'WRONG_INSURER');
    } else {
      if (!c.agentId || !c.agentId.equals(payment.agentId!)) throw ApiError.badRequest(`Policy ${c.policyNumber} belongs to a different agent.`, 'WRONG_AGENT');
      if (c.distribution !== 'shared') throw ApiError.badRequest(`Policy ${c.policyNumber} has no agent commission to pay.`, 'NO_AGENT_SHARE');
    }
    const balance = incoming ? agencyExpected(c) - (c.agencyReceivedPaise ?? 0) : agentPayable(c) - (c.agentPaidPaise ?? 0);
    if (item.amountPaise > balance) throw ApiError.badRequest(`Policy ${c.policyNumber} has only ₹${(balance / 100).toFixed(2)} left to settle.`, 'OVER_ALLOCATED');
    const [field, expected] = incoming ? (['agencyReceivedPaise', agencyExpectedExpr] as const) : (['agentPaidPaise', agentPayableExpr] as const);
    const moved = await Commission.updateOne(
      { _id: c._id, status: 'Approved', onHold: { $ne: true }, $expr: { $lte: [{ $add: [{ $ifNull: [`$${field}`, 0] }, item.amountPaise] }, expected] } },
      { $inc: { [field]: item.amountPaise }, $set: { updatedBy: actorId }, $push: { history: { at: new Date(), by: actorId, action: incoming ? 'receipt' : 'payout', from: payment.reference, to: String(item.amountPaise) } } },
      { session }
    );
    if (moved.modifiedCount !== 1) throw ApiError.badRequest(`Policy ${c.policyNumber} has changed. Refresh and try again.`, 'OVER_ALLOCATED');
    docs.push({ paymentId: payment._id, commissionId: c._id, policyId: c.policyId, policyNumber: c.policyNumber, direction: payment.direction, beneficiaryAgentId: incoming ? null : c.agentId, amountPaise: item.amountPaise, batchKey, notes: item.notes || null, createdBy: actorId });
  }
  await CommissionAllocation.create(docs, { session, ordered: true });
  return total;
};

const newReference = (direction: PaymentDirection, date: Date) => `${direction === 'incoming' ? 'RCV' : 'PAY'}-${date.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

export const create = async (input: CreatePaymentInput, actorId: Types.ObjectId) => {
  const { CommissionPayment, InsuranceCompany } = tenantModels();
  const repeat = await CommissionPayment.findOne({ idempotencyKey: input.idempotencyKey }).select('_id').lean();
  if (repeat) return get(repeat._id.toString());
  let insurerName: string | null = null;
  if (input.direction === 'incoming') {
    const company = await InsuranceCompany.findById(input.insuranceCompanyId).select('name').lean();
    if (!company) throw ApiError.badRequest('Insurance company not found.', 'INSURER_NOT_FOUND');
    insurerName = company.name;
  } else {
    const agentId = new Types.ObjectId(input.agentId!);
    if (!(await agentRefs([agentId])).get(agentId.toString())) throw ApiError.badRequest('Agent not found.', 'AGENT_NOT_FOUND');
  }
  const paymentDate = new Date(`${input.paymentDate}T12:00:00+05:30`);
  const allocated = (input.allocations ?? []).reduce((n, a) => n + a.amountPaise, 0);
  if (allocated > input.amountPaise) throw ApiError.badRequest('You can’t allocate more than the payment amount.', 'OVER_PAYMENT');
  try {
    const id = await inTenantTransaction(async (session) => {
      const [doc] = await CommissionPayment.create(
        [
          {
            direction: input.direction,
            reference: newReference(input.direction, paymentDate),
            idempotencyKey: input.idempotencyKey,
            insuranceCompanyId: input.direction === 'incoming' ? input.insuranceCompanyId : null,
            insurerName,
            agentId: input.direction === 'outgoing' ? input.agentId : null,
            amountPaise: input.amountPaise,
            allocatedPaise: 0,
            paymentDate,
            mode: input.mode,
            transactionRef: input.transactionRef || null,
            bankRef: input.bankRef || null,
            notes: input.notes || null,
            createdBy: actorId,
            history: [{ at: new Date(), by: actorId, action: 'recorded', from: null, to: String(input.amountPaise) }],
          },
        ],
        { session }
      );
      if (input.allocations?.length) await applyAllocations(session, doc.toObject() as ICommissionPayment, input.allocations, actorId, `${input.idempotencyKey}:create`);
      return doc._id;
    });
    await audit(actorId, 'recorded', id, { direction: input.direction, amountPaise: input.amountPaise, allocatedPaise: allocated });
    return get(id.toString());
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const raced = await CommissionPayment.findOne({ idempotencyKey: input.idempotencyKey }).select('_id').lean();
      if (raced) return get(raced._id.toString());
    }
    throw error;
  }
};

export const allocate = async (id: string, input: AllocateInput, actorId: Types.ObjectId) => {
  assertObjectId(id, 'payment');
  const { CommissionPayment, CommissionAllocation } = tenantModels();
  const paymentId = new Types.ObjectId(id);
  const batchKey = `${id}:${input.idempotencyKey}`;
  if (await CommissionAllocation.exists({ batchKey })) return get(id);
  try {
    const total = await inTenantTransaction(async (session) => {
      const payment = (await CommissionPayment.findById(paymentId).session(session).lean()) as ICommissionPayment | null;
      if (!payment) throw ApiError.notFound('Payment not found');
      return applyAllocations(session, payment, input.allocations, actorId, batchKey);
    });
    await audit(actorId, 'allocated', paymentId, { amountPaise: total, policies: input.allocations.length });
  } catch (error) {
    if ((error as { code?: number }).code === 11000 && (await CommissionAllocation.exists({ batchKey }))) return get(id);
    throw error;
  }
  return get(id);
};

/** Undoes one allocation inside a transaction: the money goes back to the payment's unallocated amount. */
const undoAllocation = async (session: ClientSession, a: ICommissionAllocation, actorId: Types.ObjectId, reason: string, reference: string) => {
  const { Commission, CommissionAllocation } = tenantModels();
  const now = new Date();
  const marked = await CommissionAllocation.updateOne({ _id: a._id, state: 'Active' }, { $set: { state: 'Reversed', reversedAt: now, reversedBy: actorId, reversalReason: reason } }, { session });
  if (marked.modifiedCount !== 1) throw ApiError.conflict('This allocation was already reversed.', 'ALREADY_REVERSED');
  const field = a.direction === 'incoming' ? 'agencyReceivedPaise' : 'agentPaidPaise';
  const back = await Commission.updateOne(
    { _id: a.commissionId, [field]: { $gte: a.amountPaise } },
    { $inc: { [field]: -a.amountPaise }, $set: { updatedBy: actorId }, $push: { history: { at: now, by: actorId, action: a.direction === 'incoming' ? 'receipt_reversed' : 'payout_reversed', from: reference, to: String(a.amountPaise) } } },
    { session }
  );
  if (back.modifiedCount !== 1) throw ApiError.conflict('The commission balance does not match this allocation.', 'LEDGER_MISMATCH');
};

export const reverseAllocation = async (paymentId: string, allocationId: string, reason: string, actorId: Types.ObjectId) => {
  assertObjectId(paymentId, 'payment');
  assertObjectId(allocationId, 'allocation');
  const { CommissionAllocation, CommissionPayment } = tenantModels();
  const amount = await inTenantTransaction(async (session) => {
    const a = (await CommissionAllocation.findOne({ _id: new Types.ObjectId(allocationId), paymentId: new Types.ObjectId(paymentId) }).session(session).lean()) as ICommissionAllocation | null;
    if (!a) throw ApiError.notFound('Allocation not found');
    if (a.state !== 'Active') throw ApiError.conflict('This allocation was already reversed.', 'ALREADY_REVERSED');
    const payment = await CommissionPayment.findById(a.paymentId).select('reference').session(session).lean();
    await undoAllocation(session, a, actorId, reason, payment?.reference ?? '');
    await CommissionPayment.updateOne({ _id: a.paymentId, allocatedPaise: { $gte: a.amountPaise } }, { $inc: { allocatedPaise: -a.amountPaise }, $push: { history: { at: new Date(), by: actorId, action: 'allocation_reversed', from: a.policyNumber, to: String(a.amountPaise) } } }, { session });
    return a.amountPaise;
  });
  await audit(actorId, 'allocation_reversed', new Types.ObjectId(paymentId), { allocationId, amountPaise: amount, reason });
  return get(paymentId);
};

/** Reverses a whole payment and all its allocations. It stays on record, marked Reversed. */
export const reverse = async (id: string, reason: string, actorId: Types.ObjectId) => {
  assertObjectId(id, 'payment');
  const { CommissionAllocation, CommissionPayment } = tenantModels();
  const paymentId = new Types.ObjectId(id);
  await inTenantTransaction(async (session) => {
    const payment = await CommissionPayment.findById(paymentId).session(session).lean();
    if (!payment) throw ApiError.notFound('Payment not found');
    if (payment.state !== 'Active') throw ApiError.conflict('This payment was already reversed.', 'ALREADY_REVERSED');
    const active = (await CommissionAllocation.find({ paymentId, state: 'Active' }).session(session).lean()) as ICommissionAllocation[];
    for (const a of active) await undoAllocation(session, a, actorId, reason, payment.reference);
    const now = new Date();
    const done = await CommissionPayment.updateOne({ _id: paymentId, state: 'Active' }, { $set: { state: 'Reversed', allocatedPaise: 0, reversedAt: now, reversedBy: actorId, reversalReason: reason }, $push: { history: { at: now, by: actorId, action: 'reversed', from: null, to: String(payment.amountPaise) } } }, { session });
    if (done.modifiedCount !== 1) throw ApiError.conflict('This payment was already reversed.', 'ALREADY_REVERSED');
  });
  await audit(actorId, 'reversed', paymentId, { reason });
  return get(id);
};

/** A PDF proof of the payment, kept in the tenant's document folder. */
export const attach = async (id: string, file: { path: string; originalname: string; size: number }, actorId: Types.ObjectId) => {
  try {
    assertObjectId(id, 'payment');
    const { CommissionPayment } = tenantModels();
    const payment = await CommissionPayment.findById(id).select('attachment').lean();
    if (!payment) throw ApiError.notFound('Payment not found');
    const handle = await fsp.open(file.path, 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0).finally(() => handle.close());
    if (!buffer.subarray(0, bytesRead).includes(Buffer.from('%PDF-'))) throw ApiError.badRequest('Attach a PDF file.', 'NOT_A_PDF');
    await assertCleanUpload(file.path);
    const tenantId = getContext()!.tenantId!.toString();
    const documentId = await getDocumentStore().saveCopy(tenantId, file.path);
    const fileName = file.originalname.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200) || 'payment.pdf';
    // Google Drive (when connected): kept on the server and queued for the background copy.
    const driveSync = await queueForDrive('commission_attachment');
    await CommissionPayment.updateOne({ _id: payment._id }, { $set: { attachment: { documentId, fileName, sizeBytes: file.size, ...(driveSync ? { driveSync } : {}) } }, $push: { history: { at: new Date(), by: actorId, action: 'attachment', from: payment.attachment?.fileName ?? null, to: fileName } } });
    // An earlier file stays stored: the payment's history refers to it.
    await audit(actorId, 'attachment_added', payment._id);
    return get(id);
  } finally {
    await fsp.rm(file.path, { force: true }).catch(() => undefined);
  }
};

export const attachment = async (id: string) => {
  assertObjectId(id, 'payment');
  const row = await tenantModels().CommissionPayment.findOne({ _id: new Types.ObjectId(id), ...paymentScope() }).select('attachment').lean();
  if (!row?.attachment) throw ApiError.notFound('No attachment on this payment.');
  const att = row.attachment;
  const tenantId = getContext()!.tenantId!.toString();
  const content = await prepareStored(att, att.documentId, (range) => getDocumentStore().open(tenantId, att.documentId, range));
  return { content, fileName: att.fileName, sizeBytes: att.sizeBytes ?? null, etag: documentEtag('attachment', att.documentId, att.sizeBytes) };
};

/** Unallocated money per direction, for the same filters as the page. */
export const unallocatedTotals = async (q: Pick<PaymentFilters, 'insuranceCompanyId' | 'agentId' | 'from' | 'to'>) => {
  const incomingFilter = paymentFilter({ ...q, agentId: undefined, direction: 'incoming' });
  const outgoingFilter = paymentFilter({ ...q, insuranceCompanyId: undefined, direction: 'outgoing' });
  const sum = async (filter: Record<string, unknown>) => {
    const [r] = await tenantModels().CommissionPayment.aggregate<{ n: number; count: number }>([
      { $match: { ...filter, state: 'Active', $expr: { $lt: ['$allocatedPaise', '$amountPaise'] } } },
      { $group: { _id: null, n: { $sum: { $subtract: ['$amountPaise', '$allocatedPaise'] } }, count: { $sum: 1 } } },
    ]);
    return { amountPaise: r?.n ?? 0, count: r?.count ?? 0 };
  };
  const agent = currentAgentId();
  const [incoming, outgoing] = await Promise.all([agent ? Promise.resolve({ amountPaise: 0, count: 0 }) : sum(incomingFilter), sum(outgoingFilter)]);
  return { incoming, outgoing };
};

const rupees = (paise?: number | null) => (paise === null || paise === undefined ? '' : (paise / 100).toFixed(2));
const day = indiaDay;

export const exportPayments = async (q: PaymentFilters) => {
  const found = await tenantModels().CommissionPayment.find(paymentFilter(q)).select('-history').sort({ paymentDate: -1 }).limit(10_001).lean();
  const rows = await presentPayments(found.slice(0, 10_000) as ICommissionPayment[]);
  return {
    truncated: found.length > 10_000,
    rows: [
      ['Payment reference', 'Type', 'From / to', 'Amount', 'Allocated', 'Unallocated', 'Status', 'Payment date', 'Mode', 'Transaction reference', 'Bank reference', 'Notes'],
      ...rows.map((p) => [p.reference, p.direction === 'incoming' ? 'Agency receipt' : 'Agent payout', p.party, rupees(p.amountPaise), rupees(p.allocatedPaise), rupees(p.unallocatedPaise), p.paymentStatus, day(p.paymentDate), p.mode, p.transactionRef ?? '', p.bankRef ?? '', p.notes ?? '']),
    ],
  };
};

export const exportAllocations = async (q: PaymentFilters) => {
  const { CommissionPayment, CommissionAllocation } = tenantModels();
  const payments = await CommissionPayment.find(paymentFilter(q)).select('reference direction insurerName agentId paymentDate').limit(10_000).lean();
  const byId = new Map(payments.map((p) => [p._id.toString(), p]));
  const found = await CommissionAllocation.find({ paymentId: { $in: payments.map((p) => p._id) } }).sort({ createdAt: -1 }).limit(10_001).lean();
  const agents = await agentRefs(payments.map((p) => p.agentId));
  return {
    truncated: found.length > 10_000,
    rows: [
      ['Payment reference', 'Type', 'From / to', 'Payment date', 'Policy number', 'Allocated', 'Status', 'Allocated on', 'Reversal reason'],
      ...found.slice(0, 10_000).map((a) => {
        const p = byId.get(a.paymentId.toString());
        return [p?.reference ?? '', a.direction === 'incoming' ? 'Agency receipt' : 'Agent payout', a.direction === 'incoming' ? (p?.insurerName ?? '') : (p?.agentId ? (agents.get(p.agentId.toString())?.name ?? '') : ''), day(p?.paymentDate), a.policyNumber, rupees(a.amountPaise), a.state, day(a.createdAt), a.reversalReason ?? ''];
      }),
    ],
  };
};
