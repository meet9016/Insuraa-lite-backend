/**
 * The commission ledger: what one record means in money, in two separate directions.
 *
 *   Insurer -> Agency   expected = payout after TDS + adjustments     received = allocated receipts
 *   Agency  -> Agent    payable  = agent's share after TDS + adjustments   paid = allocated payouts
 *
 * The agent's share is PART of the insurer commission, never added on top of it: agency retained =
 * gross commission - agent's gross share. Receiving money never pays an agent.
 *
 * distribution
 *   agency  all of it stays with the agency (no agent, or an agent credited for the sale only)
 *   shared  an agent has a share
 *   unset   an older record (or one saved without a choice) on a policy with an agent. Its share was
 *           never recorded, so none is invented: it shows as "share not set".
 *
 * A Paid status exists only on older records ("Paid Earlier"): they say something was paid but not
 * by which transaction, so they are neither counted as received nor as outstanding.
 * All statuses are calculated from these figures; none is stored.
 */
import type { ICommission } from './commission.model.js';

export const AGENCY_SETTLEMENTS = ['Pending', 'Partially Settled', 'Settled', 'On Hold', 'Cancelled', 'Paid Earlier'] as const;
export const AGENT_SETTLEMENTS = ['Payable', 'Partially Paid', 'Paid', 'On Hold', 'Cancelled'] as const;
export type AgencySettlement = (typeof AGENCY_SETTLEMENTS)[number];
export type AgentSettlement = (typeof AGENT_SETTLEMENTS)[number];

type LedgerRecord = Pick<ICommission, 'status' | 'commissionPaise' | 'payoutPaise'> & Partial<Pick<ICommission, 'agentId' | 'distribution' | 'agentGrossPaise' | 'agentNetPaise' | 'agencyAdjustmentPaise' | 'agentAdjustmentPaise' | 'agencyReceivedPaise' | 'agentPaidPaise' | 'onHold'>>;

export const distributionOf = (c: Pick<LedgerRecord, 'distribution' | 'agentId'>) => c.distribution ?? (c.agentId ? 'unset' : 'agency');

export const agencyExpected = (c: LedgerRecord) => Math.max(0, c.payoutPaise + (c.agencyAdjustmentPaise ?? 0));
export const agentPayable = (c: LedgerRecord) => (distributionOf(c) === 'shared' ? Math.max(0, (c.agentNetPaise ?? 0) + (c.agentAdjustmentPaise ?? 0)) : 0);

export const ledgerOf = (c: LedgerRecord) => {
  const expected = agencyExpected(c);
  const received = c.agencyReceivedPaise ?? 0;
  const distribution = distributionOf(c);
  const agencyStatus: AgencySettlement =
    c.status === 'Cancelled' ? 'Cancelled' : c.status === 'Paid' && !received ? 'Paid Earlier' : c.onHold ? 'On Hold' : !received ? 'Pending' : received < expected ? 'Partially Settled' : 'Settled';
  const payable = agentPayable(c);
  const paid = c.agentPaidPaise ?? 0;
  const agentStatus: AgentSettlement = c.status === 'Cancelled' ? 'Cancelled' : c.onHold ? 'On Hold' : !paid ? 'Payable' : paid < payable ? 'Partially Paid' : 'Paid';
  return {
    distribution,
    needsShare: distribution === 'unset' && c.status !== 'Cancelled',
    grossPaise: c.commissionPaise,
    retainedPaise: c.commissionPaise - (distribution === 'shared' ? (c.agentGrossPaise ?? 0) : 0),
    agency: { expectedPaise: expected, receivedPaise: received, outstandingPaise: agencyStatus === 'Paid Earlier' || agencyStatus === 'Cancelled' ? 0 : Math.max(0, expected - received), status: agencyStatus },
    agent: distribution === 'shared' ? { payablePaise: payable, paidPaise: paid, outstandingPaise: agentStatus === 'Cancelled' ? 0 : Math.max(0, payable - paid), status: agentStatus } : null,
  };
};

/* ---------- the same figures as database expressions (records saved before this may lack the fields) ---------- */

const n = (field: string) => ({ $ifNull: [`$${field}`, 0] });
export const agencyExpectedExpr = { $max: [0, { $add: ['$payoutPaise', n('agencyAdjustmentPaise')] }] };
export const agencyReceivedExpr = n('agencyReceivedPaise');
export const agentPayableExpr = { $cond: [{ $eq: ['$distribution', 'shared'] }, { $max: [0, { $add: [n('agentNetPaise'), n('agentAdjustmentPaise')] }] }, 0] };
export const agentPaidExpr = n('agentPaidPaise');
/** What an agent sees as theirs: their share, or for a record whose share was never set, its payout (as before). */
export const agentAmountExpr = { $cond: [{ $eq: ['$distribution', 'shared'] }, agentPayableExpr, '$payoutPaise'] };
/** Records an agent has a stake in: never those the agency keeps entirely. */
export const NOT_AGENCY_ONLY = { distribution: { $ne: 'agency' } };

const live = { status: { $nin: ['Cancelled', 'Paid'] }, onHold: { $ne: true } };

export const agencySettlementFilter = (s: AgencySettlement): Record<string, unknown> => {
  switch (s) {
    case 'Cancelled':
      return { status: 'Cancelled' };
    case 'Paid Earlier':
      return { status: 'Paid', $expr: { $eq: [agencyReceivedExpr, 0] } };
    case 'On Hold':
      return { status: { $ne: 'Cancelled' }, onHold: true };
    case 'Pending':
      return { ...live, $expr: { $eq: [agencyReceivedExpr, 0] } };
    case 'Partially Settled':
      return { ...live, $expr: { $and: [{ $gt: [agencyReceivedExpr, 0] }, { $lt: [agencyReceivedExpr, agencyExpectedExpr] }] } };
    default:
      return { ...live, $expr: { $and: [{ $gt: [agencyReceivedExpr, 0] }, { $gte: [agencyReceivedExpr, agencyExpectedExpr] }] } };
  }
};

export const agentSettlementFilter = (s: AgentSettlement): Record<string, unknown> => {
  const shared = { distribution: 'shared' };
  switch (s) {
    case 'Cancelled':
      return { ...shared, status: 'Cancelled' };
    case 'On Hold':
      return { ...shared, status: { $ne: 'Cancelled' }, onHold: true };
    case 'Payable':
      return { ...shared, status: { $ne: 'Cancelled' }, onHold: { $ne: true }, $expr: { $eq: [agentPaidExpr, 0] } };
    case 'Partially Paid':
      return { ...shared, status: { $ne: 'Cancelled' }, onHold: { $ne: true }, $expr: { $and: [{ $gt: [agentPaidExpr, 0] }, { $lt: [agentPaidExpr, agentPayableExpr] }] } };
    default:
      return { ...shared, status: { $ne: 'Cancelled' }, onHold: { $ne: true }, $expr: { $and: [{ $gt: [agentPaidExpr, 0] }, { $gte: [agentPaidExpr, agentPayableExpr] }] } };
  }
};
