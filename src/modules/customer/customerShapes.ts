/**
 * What a customer may see of the agency's records. Every customer-app response is built here, from an
 * explicit allow-list, so staff-only fields (commission, reference by, notes, history actors,
 * intermediary / IMD codes, created/updated by, internal ids) can never leak by accident.
 * Amounts stay in paise; date-only values are YYYY-MM-DD strings (no time-zone shift in the app).
 */
import { Types } from 'mongoose';
import { IPolicy } from '../tenant/policies/policy.model.js';
import { effectiveStatus } from '../tenant/policies/policy.service.js';
import { IClaim, CLAIM_STATUSES } from '../tenant/claims/claim.model.js';

const DAY_MS = 86_400_000;

export const dateOnly = (d?: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** Start of today in UTC, the same reference effectiveStatus() uses. */
export const startOfTodayUtc = () => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

/** Whole days from today to the date (negative: in the past). */
export const daysFromToday = (d: Date) => Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - startOfTodayUtc().getTime()) / DAY_MS);

type PolicyLike = Pick<IPolicy, '_id' | 'policyNumber' | 'type' | 'insurer' | 'planName' | 'status' | 'sumInsuredPaise' | 'premiumPaise' | 'premiumFrequency' | 'startDate' | 'endDate' | 'documents' | 'insuredPersons'>;

export const policyBrief = (p: PolicyLike) => {
  const status = effectiveStatus(p);
  return {
    id: p._id.toString(),
    policyNumber: p.policyNumber,
    type: p.type,
    insurer: p.insurer,
    planName: p.planName ?? null,
    status,
    sumInsuredPaise: p.sumInsuredPaise,
    premiumPaise: p.premiumPaise,
    premiumFrequency: p.premiumFrequency,
    startDate: dateOnly(p.startDate),
    endDate: dateOnly(p.endDate),
    daysToExpiry: daysFromToday(p.endDate),
    documentsCount: p.documents?.length ?? 0,
    insuredCount: p.insuredPersons?.length ?? 0,
  };
};

export const POLICY_BRIEF_FIELDS = 'policyNumber type insurer planName status sumInsuredPaise premiumPaise premiumFrequency startDate endDate documents insuredPersons';
export const POLICY_DETAIL_FIELDS = `${POLICY_BRIEF_FIELDS} planType policyTermYears premiumTermYears issueDate premiumEndDate maturityAmountPaise netPremiumPaise gstPaise addons nominee tpaName details agentId`;

/** Type-specific details (vehicle, cover type, ...): only plain text / number values. */
const safeDetails = (details: IPolicy['details']) => {
  if (!details || typeof details !== 'object') return null;
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(details)) if ((typeof v === 'string' && v.trim()) || typeof v === 'number') out[k] = v;
  return Object.keys(out).length ? out : null;
};

export const policyDetail = (p: IPolicy, agent: { name: string; phone: string | null; email: string | null } | null) => ({
  ...policyBrief(p),
  planType: p.planType ?? null,
  policyTermYears: p.policyTermYears ?? null,
  premiumTermYears: p.premiumTermYears ?? null,
  issueDate: dateOnly(p.issueDate),
  premiumEndDate: dateOnly(p.premiumEndDate),
  maturityAmountPaise: p.maturityAmountPaise ?? null,
  netPremiumPaise: p.netPremiumPaise ?? null,
  gstPaise: p.gstPaise ?? null,
  insuredPersons: (p.insuredPersons ?? []).map((ip) => ({ name: ip.name, relationship: ip.relationship ?? null, gender: ip.gender ?? null, age: ip.age ?? null })),
  nominee: p.nominee?.name ? { name: p.nominee.name, relationship: p.nominee.relationship ?? null } : null,
  addons: (p.addons ?? []).map((a) => ({ name: a.name, premiumPaise: a.premiumPaise ?? null })),
  tpaName: p.tpaName ?? null,
  details: safeDetails(p.details),
  agent,
  documents: (p.documents ?? []).map((d) => ({ documentId: d.documentId, fileName: d.fileName, sizeBytes: d.sizeBytes, pages: d.pages ?? null, uploadedAt: d.uploadedAt })),
});

/** Claims: status changes only (no staff identities); the decision note stays internal (roadmap Q10). */
export const claimBrief = (c: Pick<IClaim, '_id' | 'claimNumber' | 'policyId' | 'incidentDate' | 'reportedDate' | 'claimedAmountPaise' | 'approvedAmountPaise' | 'settledAmountPaise' | 'status'>, policy?: { _id: Types.ObjectId; policyNumber: string; type: string; insurer: string } | null) => ({
  id: c._id.toString(),
  claimNumber: c.claimNumber,
  policy: policy ? { id: policy._id.toString(), policyNumber: policy.policyNumber, type: policy.type, insurer: policy.insurer } : null,
  incidentDate: dateOnly(c.incidentDate),
  reportedDate: dateOnly(c.reportedDate),
  claimedAmountPaise: c.claimedAmountPaise,
  approvedAmountPaise: c.approvedAmountPaise ?? null,
  settledAmountPaise: c.settledAmountPaise ?? null,
  status: c.status,
  open: !['Settled', 'Closed', 'Rejected'].includes(c.status),
});

export const claimTimeline = (c: Pick<IClaim, 'history' | 'createdAt'>) => {
  const statuses = new Set<string>(CLAIM_STATUSES);
  const entries = (c.history ?? []).filter((h) => h.to && statuses.has(h.to)).map((h) => ({ at: h.at, status: h.to as string }));
  return entries.length ? entries : [{ at: c.createdAt, status: 'Submitted' }];
};
