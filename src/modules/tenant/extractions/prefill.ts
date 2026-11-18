/**
 * Turns a completed AI extraction into the policy form (FRD 8.2): values in the form's own field
 * names and units (rupees, YYYY-MM-DD), a status for every field, and suggested matches with the
 * company's existing customers, insurance companies and plans. Runs inside the tenant request (it
 * reads that company's own records only). Nothing is saved or assigned here: the user reviews the
 * form and saves it through the normal policy API (PolicyService.create).
 *
 * Field status:
 *   FOUND           printed in the PDF and accepted as is
 *   NOT_FOUND       applies to this insurance type but is not in the pages read
 *   NOT_APPLICABLE  does not apply to the detected insurance type (the form hides it)
 *   MASKED          printed partly hidden (e.g. a mobile number): the user enters it in full
 *   NEEDS_REVIEW    normalised from other wording, calculated by the backend, inconsistent with
 *                   other printed values, or not matched to an existing record
 *
 * Calculations (backend only, deterministic, never by the AI), used only when the PDF doesn't print
 * the value, and always marked NEEDS_REVIEW:
 *   end date / premium end date = start date + N years - 1 day (the usual policy convention, e.g.
 *   2025-09-05 + 1 year -> 2026-09-04); policy term from a printed start and end date when they are
 *   exactly N years apart. A printed end date that differs from start + term is kept and flagged.
 * GST: the printed total GST; when only CGST / SGST / IGST are printed, their sum (marked).
 * Premium split: net premium (before tax) = the plan's own premium + add-ons. When the PDF prints the
 * plan's premium but no add-on total, add-ons = net - plan premium (and net = plan + add-ons when only
 * those are printed); calculated values are marked.
 * Total premium: the PRINTED total is used. When net premium and GST are also printed, their sum
 * (+ stamp duty, if printed) is compared and a difference of more than Rs 1 is flagged
 * (insurers round the total to the rupee), never replaced.
 * Plan type: as printed; when not printed but a previous insurer is (portability section), Port
 * (another insurer) or Renewal (same insurer) is suggested and marked.
 * Masked values (mobile, email): never prefilled; the user enters them in full.
 * Insurance company / plan: matched with the company's own list; when not there, the printed name is
 * proposed as a new entry (`newInsuranceCompany` / `newCompanyPlan`), added when the policy is saved.
 * Family group (matches.familyGroups, when the user may read family groups): households the
 * policyholder, insured persons, nominee and contact details point to (familyMatch.service.ts).
 * Agent (matches.agent, when the user may assign agents): the printed agent / intermediary compared
 * with the Agent Master (agent.match.ts); prefill.agentId only for one clear match (same code or
 * mobile). The printed agent details are kept on the policy as printed (intermediary).
 * Company master (matches.insurer.catalog): the printed insurer resolved to one LEGAL insurer of the
 * platform catalogue and its group (masters.match.ts). Only an exact name / alias match (High) is
 * used: it selects the company's entry linked to that insurer, or proposes adding it (linked) on
 * save (prefill.catalogInsurerId). A partial or group-only match ("HDFC") lists the possible legal
 * insurers for the user to choose; nothing is guessed.
 * Insurance type (matches.insuranceType): the detected type and sub-type in the Insurance Type
 * Master (prefill.insuranceTypeCode).
 * Customers: each suggested customer has a confidence and the differences with the PDF (another
 * mobile or email on file); insured persons who are already customers are listed too. The PAN
 * (customerPan, a full printed PAN only; a masked one is shown, not used) is the strongest match:
 * the only customer with the same PAN is used automatically, whatever else differs.
 * All of these are suggestions: nothing is linked or assigned until the user saves.
 */
import { Types } from 'mongoose';
import { escapeRegex } from '../../../core/validation/common.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { IExtractionJob } from '../../platform/extractions/extractionJob.model.js';
import { insurerKey, planKey } from '../insurers/insurer.model.js';
import { getContext } from '../../../core/context/requestContext.js';
import { FamilySuggestion, suggestGroups } from '../familyGroups/familyMatch.service.js';
import { AgentCandidate, suggestAgents } from '../agents/agent.match.js';
import { InsurerMatch, TypeMatch, matchInsurer, matchInsuranceType } from '../../platform/masters/masters.match.js';
import { findCompanyByCatalog } from '../insurers/insurer.lookup.js';
import { parseEmail, parseMobile, parsePan, sameName } from '../../../core/validation/contact.js';

export type FieldStatus = 'FOUND' | 'NOT_FOUND' | 'NOT_APPLICABLE' | 'MASKED' | 'NEEDS_REVIEW';
export interface FieldInfo {
  status: FieldStatus;
  page?: number;
  /** The document's own wording, when it differs from the form value. */
  original?: string;
  note?: string;
}

/** Form field -> the extraction field it comes from, and where it applies. */
const MAP: { form: string; ai: string; kind: 'text' | 'money' | 'number' | 'date' | 'list'; only?: string[] }[] = [
  { form: 'customerName', ai: 'customer_name', kind: 'text' },
  { form: 'customerMobile', ai: 'customer_mobile', kind: 'text' },
  { form: 'customerEmail', ai: 'customer_email', kind: 'text' },
  { form: 'customerAddress', ai: 'customer_address', kind: 'text' },
  { form: 'customerPan', ai: 'customer_pan', kind: 'text' },
  { form: 'customerDateOfBirth', ai: 'policyholder_date_of_birth', kind: 'date' },
  { form: 'customerGender', ai: 'policyholder_gender', kind: 'list' },
  { form: 'insurer', ai: 'insurance_company_name', kind: 'text' },
  { form: 'planName', ai: 'plan_name', kind: 'text' },
  { form: 'policyNumber', ai: 'policy_number', kind: 'text' },
  { form: 'premiumFrequency', ai: 'payment_mode', kind: 'list' },
  { form: 'planType', ai: 'plan_type', kind: 'list' },
  { form: 'policyTermYears', ai: 'policy_term', kind: 'number' },
  { form: 'premiumTermYears', ai: 'policy_premium_term', kind: 'number', only: ['Life'] },
  { form: 'loginDate', ai: 'policy_login_date', kind: 'date' },
  { form: 'startDate', ai: 'policy_start_date', kind: 'date' },
  { form: 'premiumEndDate', ai: 'policy_premium_end_date', kind: 'date', only: ['Life'] },
  { form: 'endDate', ai: 'policy_end_date', kind: 'date' },
  { form: 'maturityAmount', ai: 'maturity_amount', kind: 'money', only: ['Life'] },
  { form: 'sumInsured', ai: 'sum_assured', kind: 'money' },
  { form: 'netPremium', ai: 'net_premium', kind: 'money' },
  { form: 'odPremium', ai: 'own_damage_premium', kind: 'money', only: ['Motor'] },
  { form: 'tpPremium', ai: 'tp_premium', kind: 'money', only: ['Motor'] },
  { form: 'addonPremium', ai: 'addon_premium', kind: 'money' },
  { form: 'basePremium', ai: 'base_premium', kind: 'money' },
  { form: 'gstAmount', ai: 'gst_amount', kind: 'money' },
  { form: 'gstPercent', ai: 'gst_percent', kind: 'number' },
  { form: 'stampDuty', ai: 'stamp_duty', kind: 'money' },
  { form: 'premium', ai: 'total_premium', kind: 'money' },
  { form: 'customerPaymentMode', ai: 'customer_payment_mode', kind: 'list' },
  { form: 'issueDate', ai: 'issue_date', kind: 'date' },
  { form: 'nomineeName', ai: 'nominee_name', kind: 'text' },
  { form: 'nomineeRelationship', ai: 'nominee_relationship', kind: 'text' },
  { form: 'intermediaryName', ai: 'intermediary_name', kind: 'text' },
  { form: 'intermediaryCode', ai: 'intermediary_code', kind: 'text' },
  { form: 'intermediaryPhone', ai: 'intermediary_phone', kind: 'text' },
  { form: 'tpaName', ai: 'tpa_name', kind: 'text' },
];
/** Extraction fields shown in the form's own fields (the rest go to the policy details). GST parts are only used to work out the GST. */
const COMMON_KEYS = new Set([...MAP.map((m) => m.ai), 'cgst_amount', 'sgst_amount', 'igst_amount', 'insured_persons', 'addons']);
/** Types whose policies normally list no insured persons. */
const NO_PERSONS = ['Motor', 'Home', 'Commercial'];
/** A partly hidden value: XXXX / **** in it. */
const MASKED = /\*|x{3,}/i;

const FREQUENCY: Record<string, string> = { Yearly: 'Yearly', 'Half Yearly': 'HalfYearly', Quarterly: 'Quarterly', Monthly: 'Monthly', Single: 'Single' };

const DAY = 86_400_000;
const parseDay = (v: string) => {
  const [y, m, d] = v.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
const fmt = (d: Date) => d.toISOString().slice(0, 10);
/** start + n years - 1 day (29 Feb + 1 year -> 28 Feb - 1 day... handled by clamping to the month end). */
export const addYearsMinusDay = (start: string, years: number): string => {
  const s = parseDay(start);
  const y = s.getUTCFullYear() + years;
  const lastDay = new Date(Date.UTC(y, s.getUTCMonth() + 1, 0)).getUTCDate();
  const anniversary = new Date(Date.UTC(y, s.getUTCMonth(), Math.min(s.getUTCDate(), lastDay)));
  return fmt(new Date(anniversary.getTime() - DAY));
};
/** Whole years from start to end when end = start + N years - 1 day (or exactly N years); else null. */
const wholeYears = (start: string, end: string): number | null => {
  for (let n = 1; n <= 100; n++) {
    const conv = addYearsMinusDay(start, n);
    if (conv === end || fmt(new Date(parseDay(conv).getTime() + DAY)) === end) return n;
    if (conv > end) break;
  }
  return null;
};
const POLICY_NUMBER = /^[A-Za-z0-9/_-]{3,50}$/;
const digits = (v: string) => v.replace(/\D/g, '');

export interface PolicyPrefill {
  prefill: Record<string, unknown>;
  fields: Record<string, FieldInfo>;
  matches: {
    customers: { id: string; name: string; email: string; phone: string; reasons: string[] }[];
    /** The existing customer to use without asking (one clear match), else null. */
    autoCustomerId: string | null;
    insurer: { extractedName: string | null; matchedId: string | null; candidates: { id: string; name: string }[]; catalog: InsurerMatch | null };
    insuranceType: TypeMatch | null;
    insuredCustomers: { insuredName: string; relationship: string | null; customers: { id: string; name: string; phone: string }[] }[];
    plan: { extractedName: string | null; matchedId: string | null; candidates: { id: string; name: string }[] };
    familyGroups: FamilySuggestion[];
    agent: { extracted: { name: string | null; code: string | null; phone: string | null; imdName: string | null }; candidates: AgentCandidate[]; autoAgentId: string | null } | null;
  };
}

export const buildPolicyPrefill = async (job: IExtractionJob): Promise<PolicyPrefill | null> => {
  const r = job.result;
  if (!r) return null;
  const type = job.insuranceType ?? 'Other';
  const data = r.ai_data;
  const pages = r.sourcePages ?? {};
  const originals = r.originals ?? {};
  const notes = r.notes ?? {};
  const prefill: Record<string, unknown> = { type: job.insuranceType ?? '' };
  const fields: Record<string, FieldInfo> = {
    type: job.insuranceType ? { status: 'FOUND' } : { status: 'NEEDS_REVIEW', note: 'The insurance type could not be read from the PDF. Choose it.' },
  };
  const review = (form: string, note: string) => {
    fields[form] = { ...(fields[form] ?? { status: 'FOUND' }), status: 'NEEDS_REVIEW', note: fields[form]?.note ? `${fields[form].note} ${note}` : note };
  };

  for (const m of MAP) {
    if (m.only && !m.only.includes(type)) {
      fields[m.form] = { status: 'NOT_APPLICABLE' };
      continue;
    }
    const value = data[m.ai];
    const info: FieldInfo = { status: value === null || value === undefined || value === '' ? 'NOT_FOUND' : 'FOUND' };
    if (pages[m.ai]) info.page = pages[m.ai];
    if (originals[m.ai] && originals[m.ai] !== String(value ?? '')) info.original = originals[m.ai];
    // Refused or unreadable values need a look; a known wording ("Single Premium" -> Single,
    // "IPG" -> Online) is simply FOUND, with the printed wording shown next to it.
    if (notes[m.ai]) {
      info.status = 'NEEDS_REVIEW';
      info.note = notes[m.ai];
    }
    fields[m.form] = info;
    prefill[m.form] = value === null || value === undefined ? '' : m.form === 'premiumFrequency' ? FREQUENCY[String(value)] ?? '' : value;
  }

  // Insured persons and add-ons: the printed lists (names as printed; nothing calculated).
  const list = (k: string) => (Array.isArray(data[k]) ? (data[k] as Record<string, string | number | null>[]) : []);
  const persons = list('insured_persons').map((p) => ({ name: String(p.name ?? ''), gender: p.gender ?? '', dateOfBirth: p.date_of_birth ?? '', age: p.age ?? '', relationship: p.relationship ?? '' }));
  prefill.insuredPersons = persons;
  fields.insuredPersons = persons.length ? { status: 'FOUND', page: pages.insured_persons } : { status: NO_PERSONS.includes(type) ? 'NOT_APPLICABLE' : 'NOT_FOUND' };
  const addons = list('addons').map((a) => ({ name: String(a.name ?? ''), premium: typeof a.premium === 'number' ? a.premium : '' }));
  prefill.addons = addons;
  fields.addons = addons.length
    ? { status: 'FOUND', page: pages.addons, note: addons.some((a) => a.premium !== '') ? 'Add-on premiums as printed, for reference: they are usually already part of the net premium.' : undefined }
    : { status: 'NOT_FOUND' };

  // Masked mobile: the user must type it in full.
  const mobile = typeof data.customer_mobile === 'string' ? data.customer_mobile : '';
  if (/[x*]/i.test(mobile)) {
    prefill.customerMobile = mobile;
    fields.customerMobile = { status: 'MASKED', original: mobile, page: pages.customer_mobile, note: 'Masked in the PDF: saved as printed. Replace it with the full number when you have it.' };
  }
  // PAN: only a full, valid one is used (upper case); a masked or unreadable one is shown for review.
  const printedPan = typeof data.customer_pan === 'string' ? data.customer_pan.trim() : '';
  const pan = parsePan(printedPan);
  if (printedPan && !pan) {
    prefill.customerPan = '';
    fields.customerPan = { status: MASKED.test(printedPan) ? 'MASKED' : 'NEEDS_REVIEW', original: printedPan, page: pages.customer_pan, note: MASKED.test(printedPan) ? 'Masked in the PDF. Enter the full PAN if you know it (optional).' : 'Not a valid PAN as printed. Check it (optional).' };
  } else if (pan) prefill.customerPan = pan;
  const email = typeof data.customer_email === 'string' ? data.customer_email : '';
  if (email && MASKED.test(email.split('@')[0] ?? '')) {
    prefill.customerEmail = '';
    fields.customerEmail = { status: 'MASKED', original: email, page: pages.customer_email, note: 'Masked in the PDF. Enter the full email if you know it (optional).' };
  }
  if (typeof prefill.policyNumber === 'string' && prefill.policyNumber && !POLICY_NUMBER.test(prefill.policyNumber)) review('policyNumber', 'Use letters, digits, / _ or - only.');

  // Plan type: printed value first; a printed previous insurer suggests Port / Renewal (marked).
  const previous = typeof data.previous_insurer === 'string' && data.previous_insurer.trim() ? data.previous_insurer.trim() : null;
  const current = typeof data.insurance_company_name === 'string' ? data.insurance_company_name : null;
  if (!prefill.planType && previous) {
    const same = current && insurerKey(previous) === insurerKey(current);
    prefill.planType = same ? 'Renewal' : 'Port';
    fields.planType = { status: 'NEEDS_REVIEW', page: pages.previous_insurer, note: same ? `Previous policy with the same insurer (${previous}): looks like a renewal. Check it.` : `Previous insurer printed (${previous}): looks like a ported policy. Check it.` };
  } else if (prefill.planType === 'Port' && !previous) {
    review('planType', 'Ported policy: add the previous insurer in the details if you have it.');
  }

  // GST: the printed total; else the printed CGST + SGST + IGST (marked).
  const parts = ['cgst_amount', 'sgst_amount', 'igst_amount'].map((k) => (typeof data[k] === 'number' ? (data[k] as number) : null));
  const partsSum = parts.some((p) => p !== null) ? Math.round(parts.reduce<number>((a, p) => a + (p ?? 0), 0) * 100) / 100 : null;
  if (partsSum !== null && typeof prefill.gstAmount !== 'number') {
    prefill.gstAmount = partsSum;
    fields.gstAmount = { status: 'NEEDS_REVIEW', page: pages.cgst_amount ?? pages.igst_amount, note: `Not printed as one amount; CGST + SGST + IGST = Rs ${partsSum.toLocaleString('en-IN')}. Check it.` };
  } else if (partsSum !== null && typeof prefill.gstAmount === 'number' && Math.abs(partsSum - prefill.gstAmount) > 1) {
    // Two printed GST figures disagree: the one that adds up to the printed total is used.
    const totalP = typeof prefill.premium === 'number' ? prefill.premium : null;
    const netP = typeof prefill.netPremium === 'number' ? prefill.netPremium : null;
    const extra = typeof prefill.stampDuty === 'number' ? prefill.stampDuty : 0;
    const fits = (g: number) => totalP !== null && netP !== null && Math.abs(netP + g + extra - totalP) <= 1;
    if (fits(partsSum) && !fits(prefill.gstAmount)) {
      const read = prefill.gstAmount;
      prefill.gstAmount = partsSum;
      fields.gstAmount = { status: 'FOUND', page: pages.cgst_amount ?? pages.gst_amount, original: String(read), note: `Corrected to CGST + SGST + IGST = Rs ${partsSum.toLocaleString('en-IN')}, which matches the printed total.` };
    } else {
      review('gstAmount', `CGST + SGST + IGST printed = Rs ${partsSum.toLocaleString('en-IN')}, different from the GST amount. Check which is right.`);
    }
  }

  // Dates and terms: printed values first; calculated only when missing, and marked.
  const start = typeof prefill.startDate === 'string' && prefill.startDate ? prefill.startDate : null;
  const term = typeof prefill.policyTermYears === 'number' ? prefill.policyTermYears : null;
  if (start && term && !prefill.endDate) {
    prefill.endDate = addYearsMinusDay(start, term);
    fields.endDate = { status: 'NEEDS_REVIEW', note: `Not printed; calculated as start date + ${term} year(s) - 1 day. Check it.` };
  } else if (start && term && typeof prefill.endDate === 'string' && prefill.endDate) {
    const calc = addYearsMinusDay(start, term);
    const plusOne = fmt(new Date(parseDay(calc).getTime() + DAY));
    if (prefill.endDate !== calc && prefill.endDate !== plusOne) review('endDate', `The printed end date differs from start + ${term} year(s) (${calc}). The printed date is kept.`);
  }
  if (start && !term && typeof prefill.endDate === 'string' && prefill.endDate) {
    const n = wholeYears(start, prefill.endDate);
    if (n) {
      prefill.policyTermYears = n;
      fields.policyTermYears = { status: 'NEEDS_REVIEW', note: `Not printed; calculated from the printed start and end dates (${n} year(s)). Check it.` };
    }
  }
  if (type === 'Life') {
    const premiumTerm = typeof prefill.premiumTermYears === 'number' ? prefill.premiumTermYears : null;
    if (start && premiumTerm && !prefill.premiumEndDate) {
      prefill.premiumEndDate = addYearsMinusDay(start, premiumTerm);
      fields.premiumEndDate = { status: 'NEEDS_REVIEW', note: `Not printed; calculated as start date + ${premiumTerm} year(s) - 1 day. Check it.` };
    }
  }
  if (start && typeof prefill.endDate === 'string' && prefill.endDate && prefill.endDate <= start) review('endDate', 'The end date must be after the start date.');

  // Motor: the IDV is the sum insured when the PDF prints no separate sum assured.
  if (type === 'Motor' && !prefill.sumInsured && typeof data.vehicle_value_idv === 'number') {
    prefill.sumInsured = data.vehicle_value_idv;
    fields.sumInsured = { status: 'NEEDS_REVIEW', page: pages.vehicle_value_idv, note: 'The vehicle IDV is used as the sum assured. Check it.' };
  }

  // Premium split: net = plan premium + add-ons (the missing one is worked out, marked).
  const num = (k: string) => (typeof prefill[k] === 'number' ? (prefill[k] as number) : null);
  const round2 = (v: number) => Math.round(v * 100) / 100;
  if (num('netPremium') !== null && num('basePremium') !== null && num('addonPremium') === null && num('netPremium')! >= num('basePremium')!) {
    prefill.addonPremium = round2(num('netPremium')! - num('basePremium')!);
    fields.addonPremium = { status: 'FOUND', page: pages.base_premium, note: `Net premium - plan premium = add-ons and optional covers (Rs ${(prefill.addonPremium as number).toLocaleString('en-IN')}).` };
  } else if (num('netPremium') === null && num('basePremium') !== null && num('addonPremium') !== null) {
    prefill.netPremium = round2(num('basePremium')! + num('addonPremium')!);
    fields.netPremium = { status: 'NEEDS_REVIEW', page: pages.base_premium, note: 'Not printed; plan premium + add-ons. Check it.' };
  }
  const customerPaid = originals.customer_payment_mode ?? (typeof data.customer_payment_mode === 'string' ? data.customer_payment_mode : '');
  prefill.customerPaymentPrinted = customerPaid;

  // Total premium: printed value; compared with the printed parts, never replaced.
  const total = num('premium');
  const net = num('netPremium') ?? (type === 'Motor' && num('odPremium') !== null && num('tpPremium') !== null ? num('odPremium')! + num('tpPremium')! : null);
  const gst = num('gstAmount');
  if (total !== null && net !== null && gst !== null) {
    const stamp = num('stampDuty') ?? 0;
    const sum = Math.round((net + gst + stamp) * 100) / 100;
    if (Math.abs(sum - total) > 1) review('premium', `The printed parts add up to Rs ${sum.toLocaleString('en-IN')} (net ${net.toLocaleString('en-IN')} + GST ${gst.toLocaleString('en-IN')}${stamp ? ` + stamp duty ${stamp.toLocaleString('en-IN')}` : ''}), not the printed total Rs ${total.toLocaleString('en-IN')}. Check which is right.`);
  }

  // Type-specific details: the extraction's own field names, values only.
  const details: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(data)) {
    if (COMMON_KEYS.has(k) || v === null || v === '') continue;
    if (k === 'additional_details' && v && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v as Record<string, string | number>)) details[dk] = dv;
    } else if (typeof v === 'string' || typeof v === 'number') details[k] = v;
  }
  prefill.details = details;
  prefill.notes = '';

  // Matches with the company's own records (suggestions only; the user confirms).
  const { Customer, InsuranceCompany, CompanyPlan } = tenantModels();
  const reasons = new Map<string, { doc: { _id: Types.ObjectId; name: string; email?: string; phone: string }; reasons: string[] }>();
  const add = (docs: { _id: Types.ObjectId; name: string; email?: string; phone: string }[], reason: string) => {
    for (const d of docs) {
      const entry = reasons.get(d._id.toString()) ?? { doc: d, reasons: [] };
      entry.reasons.push(reason);
      reasons.set(d._id.toString(), entry);
    }
  };
  if (pan) add(await Customer.find({ pan }).select('name email phone').limit(5).lean(), 'same PAN');
  const phone = digits(mobile).slice(-10);
  if (!/[x*]/i.test(mobile) && phone.length === 10) add(await Customer.find({ phone: { $regex: `${phone}$` } }).select('name email phone').limit(5).lean(), 'same mobile');
  if (typeof data.customer_email === 'string' && data.customer_email.includes('@')) add(await Customer.find({ email: data.customer_email.toLowerCase().trim() }).select('name email phone').limit(5).lean(), 'same email');
  if (typeof data.customer_name === 'string' && data.customer_name.trim().length >= 3) {
    const bare = data.customer_name.replace(/^(mr|mrs|ms|miss|dr|shri|smt)\.?\s+/i, '').trim();
    add(await Customer.find({ name: { $regex: `^(mr|mrs|ms|miss|dr|shri|smt)?\\.?\\s*${escapeRegex(bare)}$`, $options: 'i' } }).select('name email phone').limit(5).lean(), 'same name');
  }
  // How sure each suggestion is, and what differs from the PDF (never changed automatically).
  const printedMobile = parseMobile(mobile);
  const printedEmail = parseEmail(typeof data.customer_email === 'string' ? data.customer_email : null);
  const customers = [...reasons.values()].map(({ doc, reasons: why }) => {
    const onFile = parseMobile(doc.phone);
    const conflicts: string[] = [];
    if (printedMobile?.digits && onFile?.digits && printedMobile.digits !== onFile.digits) conflicts.push(`Mobile on file is ${doc.phone}; the PDF shows ${mobile}.`);
    if (printedMobile?.masked && onFile?.digits && printedMobile.last4 && !onFile.digits.endsWith(printedMobile.last4)) conflicts.push(`The PDF's masked mobile (${mobile}) does not end like the number on file.`);
    if (printedEmail?.email && doc.email && printedEmail.email !== doc.email.toLowerCase()) conflicts.push(`Email on file is ${doc.email}; the PDF shows ${printedEmail.email}.`);
    const confidence = why.includes('same PAN') || why.includes('same mobile') || why.includes('same email') ? 'High' : conflicts.length ? 'Low' : 'Medium';
    return { id: doc._id.toString(), name: doc.name, email: doc.email ?? '', phone: doc.phone, reasons: why, confidence, conflicts };
  });
  // A clear match is used automatically: the only customer with the same full mobile or email, or
  // the only one with the same name whose number ends like the (masked) printed one.
  const shownDigits = /[x*]/i.test(mobile) ? (mobile.match(/(\d+)$/)?.[1] ?? '') : '';
  const strong = customers.filter(
    (c) => c.reasons.includes('same mobile') || c.reasons.includes('same email') || (c.reasons.includes('same name') && shownDigits.length >= 2 && digits(c.phone).endsWith(shownDigits))
  );
  // The same PAN is decisive on its own (one person, one PAN).
  const byPan = customers.filter((c) => c.reasons.includes('same PAN'));
  const autoCustomerId = byPan.length === 1 ? byPan[0].id : byPan.length > 1 ? null : strong.length === 1 ? strong[0].id : null;
  if (customers.length) fields.customerName = { ...fields.customerName, note: `${customers.length} existing customer(s) may be this person. Select one, or create a new customer.` };

  // Insurance company and plan: the company's own list, compared by name (insurerKey / planKey,
  // recomputed from the stored names). Not there: proposed as a new entry, added on save.
  const insurerName = typeof data.insurance_company_name === 'string' && data.insurance_company_name.trim() ? data.insurance_company_name.trim() : null;
  const companies = (await InsuranceCompany.find({}).select('name').lean()).map((c) => ({ _id: c._id, name: c.name, key: insurerKey(c.name) }));
  let matchedCompany: { _id: Types.ObjectId; name: string } | null = null;
  let catalog: InsurerMatch | null = null;
  let companyCandidates: { _id: Types.ObjectId; name: string }[] = [];
  if (insurerName) {
    const key = insurerKey(insurerName);
    matchedCompany = companies.find((c) => c.key === key) ?? null;
    catalog = await matchInsurer(insurerName);
    // An exact catalogue match finds the entry linked to that legal insurer, whatever its name here.
    if (!matchedCompany && catalog.insurer) matchedCompany = await findCompanyByCatalog(new Types.ObjectId(catalog.insurer.id));
    if (matchedCompany && catalog.insurer) fields.insurer = { ...fields.insurer, note: `${catalog.insurer.legalName}${catalog.insurer.group ? ` (${catalog.insurer.group.name} group)` : ''}.` };
    if (!matchedCompany && catalog.insurer) {
      prefill.newInsuranceCompany = insurerName;
      prefill.catalogInsurerId = catalog.insurer.id;
      fields.insurer = { ...fields.insurer, note: `${catalog.insurer.legalName}${catalog.insurer.group ? ` (${catalog.insurer.group.name} group)` : ''}: new — added to your list of insurance companies when you save.` };
    } else if (!matchedCompany) {
      const first = key.split(' ')[0];
      companyCandidates = companies.filter((c) => c.key.includes(key) || key.includes(c.key) || (first && c.key.split(' ')[0] === first)).slice(0, 5);
      prefill.newInsuranceCompany = insurerName;
      if (catalog.candidates.length) review('insurer', `Not an exact insurer name. Possible legal insurers: ${catalog.candidates.map((c) => c.legalName).join('; ')}. Choose the right one.`);
      else if (companyCandidates.length) review('insurer', `Not exactly in your list. Similar: ${companyCandidates.map((c) => c.name).join(', ')}. Pick it if it is the same company; otherwise "${insurerName}" is added to your list when you save.`);
      else fields.insurer = { ...fields.insurer, note: `New: "${insurerName}" is added to your list of insurance companies when you save.` };
    }
  }
  const planName = typeof data.plan_name === 'string' && data.plan_name.trim() ? data.plan_name.trim() : null;
  let matchedPlan: { _id: Types.ObjectId; name: string } | null = null;
  let planCandidates: { _id: Types.ObjectId; name: string }[] = [];
  if (planName) {
    const plans = matchedCompany ? (await CompanyPlan.find({ companyId: matchedCompany._id }).select('name').lean()).map((p) => ({ _id: p._id, name: p.name, key: planKey(p.name) })) : [];
    const key = planKey(planName);
    matchedPlan = plans.find((p) => p.key === key) ?? null;
    if (!matchedPlan) {
      planCandidates = plans.filter((p) => p.key.includes(key) || key.includes(p.key)).slice(0, 5);
      prefill.newCompanyPlan = planName;
      const owner = matchedCompany?.name ?? insurerName ?? 'the insurance company';
      if (planCandidates.length) review('planName', `Not exactly in ${owner}'s plans. Similar: ${planCandidates.map((p) => p.name).join(', ')}. Pick it if it is the same plan; otherwise "${planName}" is added when you save.`);
      else fields.planName = { ...fields.planName, note: `New: "${planName}" is added to ${owner}'s plans when you save.` };
    }
  }
  prefill.insuranceCompanyId = matchedCompany?._id.toString() ?? '';
  prefill.companyPlanId = matchedPlan?._id.toString() ?? '';
  prefill.newInsuranceCompany ??= '';
  prefill.catalogInsurerId ??= '';

  // Insurance type and sub-type in the Insurance Type Master.
  const insuranceType = await matchInsuranceType({ formType: typeof prefill.type === 'string' ? prefill.type : null, details, printed: [data.policy_type, data.plan_name].filter((x) => typeof x === 'string').join(' ') });
  prefill.insuranceTypeCode = insuranceType.typeCode ?? '';
  prefill.newCompanyPlan ??= '';

  // Family group and agent suggestions (only for users who may use them).
  const permissions = getContext()?.permissions ?? [];
  const str = (k: string) => (typeof data[k] === 'string' ? (data[k] as string) : null);
  const familyGroups = permissions.includes('familyGroups.read')
    ? await suggestGroups({
        people: [
          { name: str('customer_name'), role: 'policyholder' as const },
          ...persons.map((p) => ({ name: p.name, relationship: p.relationship ? String(p.relationship) : null, role: 'insured' as const })),
          { name: str('nominee_name'), relationship: str('nominee_relationship'), role: 'nominee' as const },
        ],
        mobile,
        email: str('customer_email'),
        customerIds: strong.map((c) => c.id),
      })
    : [];
  const agent = permissions.includes('policies.assign') ? await suggestAgents({ name: str('intermediary_name'), code: str('intermediary_code'), phone: str('intermediary_phone') }) : null;
  prefill.agentId = agent?.autoAgentId ?? '';
  if (agent?.candidates.length) {
    fields.agentId = agent.autoAgentId
      ? { status: 'NEEDS_REVIEW', note: `Matched to ${agent.candidates[0].name} (${agent.candidates[0].reasons.map((r) => r.text).join(' ')}). Check it.` }
      : { status: 'NEEDS_REVIEW', note: 'Possible agents found from the printed agent details. Choose one, or leave it unassigned.' };
  }

  // Insured persons (other than the policyholder) who are already customers.
  const holderName = str('customer_name');
  const insuredCustomers: { insuredName: string; relationship: string | null; customers: { id: string; name: string; phone: string }[] }[] = [];
  for (const p of persons) {
    const n = typeof p.name === 'string' ? p.name.trim() : '';
    if (n.length < 3 || (holderName && sameName(n, holderName))) continue;
    const bare = n.replace(/^(mr|mrs|ms|miss|dr|shri|smt)\.?\s+/i, '').trim();
    const found = await Customer.find({ name: { $regex: `^(mr|mrs|ms|miss|dr|shri|smt)?\\.?\\s*${escapeRegex(bare)}$`, $options: 'i' } }).select('name phone').limit(3).lean();
    if (found.length) insuredCustomers.push({ insuredName: n, relationship: p.relationship ? String(p.relationship) : null, customers: found.map((c) => ({ id: c._id.toString(), name: c.name, phone: c.phone })) });
  }

  return {
    prefill,
    fields,
    matches: {
      customers,
      autoCustomerId,
      insurer: { extractedName: insurerName, matchedId: matchedCompany?._id.toString() ?? null, candidates: companyCandidates.map((c) => ({ id: c._id.toString(), name: c.name })), catalog },
      insuranceType: insuranceType.typeCode ? insuranceType : null,
      insuredCustomers,
      plan: { extractedName: planName, matchedId: matchedPlan?._id.toString() ?? null, candidates: planCandidates.map((p) => ({ id: p._id.toString(), name: p.name })) },
      familyGroups,
      agent,
    },
  };
};
