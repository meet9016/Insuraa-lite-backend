/**
 * Checks the AI's JSON against the field list (prompts.ts) without inventing anything:
 *   - detected_insurance_type must be one of Insuraa's types; otherwise null (common fields only),
 *   - only the fields of the detected type are kept, each present (missing => null),
 *   - numbers: a number, or plain digits like "25,000" (read as that number, with a warning),
 *   - fixed lists (payment mode, customer payment mode, plan type, cover types...) accept the listed
 *     value or a known synonym ("Annual" => Yearly, "NEFT" / "IPG" => Online, "Single Premium" => Single,
 *     "Portability" => Port, "Individual" => Single cover);
 *     anything else becomes null with a warning, so the form never gets an unknown option,
 *   - terms in years must be whole numbers 1–100; dates must be YYYY-MM-DD (kept but flagged otherwise),
 *   - lists (insured persons, add-ons): arrays of objects with the listed item fields only, each
 *     value checked like above (bad values become null), items without a name dropped, capped,
 *   - "_source_pages" is kept only for fields with a value and pages within the processed pages.
 * Throws InvalidAiResponse when the reply isn't a JSON object with at least one expected field.
 * Values are never logged.
 */
import { ExtractionResult } from '../extractionJob.model.js';
import { COMMON_FIELDS, FieldSpec, INSURANCE_TYPES, InsuranceType, fieldsFor } from './prompts.js';

export class InvalidAiResponse extends Error {
  constructor() {
    super('AI_INVALID_RESPONSE');
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const humanize = (key: string) => key.replace(/_/g, ' ');
const squash = (v: string) => v.toLowerCase().replace(/[^a-z0-9+]/g, '');

/** Known ways documents write the listed values. */
const SYNONYMS: Record<string, Record<string, string>> = {
  payment_mode: { annualpremium: 'Yearly', yearlypremium: 'Yearly', annual: 'Yearly', annually: 'Yearly', yearly: 'Yearly', year: 'Yearly', halfyearly: 'Half Yearly', semiannual: 'Half Yearly', semiannually: 'Half Yearly', quarterly: 'Quarterly', monthly: 'Monthly', single: 'Single', singlepremium: 'Single', onetime: 'Single', onetimepremium: 'Single', lumpsum: 'Single' },
  customer_payment_mode: { cash: 'Cash', online: 'Online', onlinepayment: 'Online', ipg: 'Online', paymentgateway: 'Online', internetbanking: 'Online', wallet: 'Online', neft: 'Online', rtgs: 'Online', imps: 'Online', upi: 'Online', card: 'Online', creditcard: 'Online', debitcard: 'Online', netbanking: 'Online', cheque: 'Cheque', check: 'Cheque', dd: 'Cheque', demanddraft: 'Cheque', ecs: 'ECS', nach: 'ECS', autodebit: 'ECS', standinginstruction: 'ECS', si: 'ECS' },
  plan_type: { fresh: 'Fresh', new: 'Fresh', newpolicy: 'Fresh', newbusiness: 'Fresh', renewal: 'Renewal', renew: 'Renewal', renewed: 'Renewal', renewalpolicy: 'Renewal', port: 'Port', ported: 'Port', portability: 'Port', portin: 'Port', portedin: 'Port', portedpolicy: 'Port' },
  policyholder_gender: { m: 'Male', male: 'Male', man: 'Male', f: 'Female', female: 'Female', woman: 'Female', thirdgender: 'Other', transgender: 'Other', other: 'Other' },
  gender: { m: 'Male', male: 'Male', man: 'Male', f: 'Female', female: 'Female', woman: 'Female', thirdgender: 'Other', transgender: 'Other', other: 'Other' },
  health_cover_type: { single: 'Single', individual: 'Single', singleperson: 'Single', self: 'Single', floater: 'Floater', familyfloater: 'Floater', family: 'Floater', group: 'Group', groupmediclaim: 'Group', grouphealth: 'Group' },
};

const normaliseListValue = (key: string, value: string, spec: FieldSpec): string | null => {
  const exact = spec.values!.find((v) => v.toLowerCase() === value.trim().toLowerCase());
  if (exact) return exact;
  return SYNONYMS[key]?.[squash(value)] ?? spec.values!.find((v) => squash(v) === squash(value)) ?? null;
};

/** One list item: only the item fields, each a plain value of the right kind (else null). */
const cleanItem = (raw: unknown, items: Record<string, FieldSpec>): Record<string, string | number | null> | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const out: Record<string, string | number | null> = {};
  for (const [key, spec] of Object.entries(items)) {
    const v = input[key];
    if (v === undefined || v === null || v === '') out[key] = null;
    else if (spec.type === 'number') {
      const num = typeof v === 'number' ? v : typeof v === 'string' && /^-?[\d,]+(\.\d+)?$/.test(v.trim().replace(/^(rs\.?|inr|₹)\s*/i, '')) ? Number(v.trim().replace(/^(rs\.?|inr|₹)\s*/i, '').replace(/,/g, '')) : NaN;
      out[key] = Number.isFinite(num) && (!spec.range || (num >= spec.range[0] && num <= spec.range[1])) ? num : null;
    } else if (typeof v === 'string' || typeof v === 'number') {
      const text = String(v).trim().slice(0, 200);
      if (spec.values) out[key] = SYNONYMS[key]?.[squash(text)] ?? spec.values.find((x) => x.toLowerCase() === text.toLowerCase()) ?? null;
      else if (spec.type === 'date') out[key] = DATE.test(text) ? text : null;
      else out[key] = text;
    } else out[key] = null;
  }
  return out;
};

export interface ValidatedExtraction {
  insuranceType: InsuranceType | null;
  result: ExtractionResult;
}

export const validateResult = (raw: string, processedPages: number): ValidatedExtraction => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidAiResponse();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new InvalidAiResponse();
  const input = parsed as Record<string, unknown>;
  if (!Object.keys(COMMON_FIELDS).some((key) => key in input) && !('detected_insurance_type' in input)) throw new InvalidAiResponse();

  const warnings: string[] = [];
  // Per field: the document's own wording when it was changed or refused, and a note for the form.
  const originals: Record<string, string> = {};
  const notes: Record<string, string> = {};
  const detected = typeof input.detected_insurance_type === 'string' ? INSURANCE_TYPES.find((t) => t.toLowerCase() === (input.detected_insurance_type as string).trim().toLowerCase()) ?? null : null;
  if (!detected) warnings.push('The insurance type could not be determined from the document; only the common fields are shown.');

  const schema = fieldsFor(detected);
  const data: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(schema)) {
    const value = input[key];
    if (value === undefined || value === null || value === '') {
      data[key] = spec.type === 'object' ? {} : spec.type === 'list' ? [] : null;
      continue;
    }
    if (spec.type === 'list') {
      if (!Array.isArray(value)) {
        data[key] = [];
        warnings.push(`${humanize(key)} was not a list and was left empty.`);
        continue;
      }
      // Items need their main value (a person's / add-on's name); anything else is dropped.
      const items = value.map((v) => cleanItem(v, spec.items ?? {})).filter((v): v is Record<string, string | number | null> => !!v && (!('name' in (spec.items ?? {})) || (typeof v.name === 'string' && v.name.length > 0)));
      data[key] = items.slice(0, spec.maxItems ?? 20);
      if (items.length > (spec.maxItems ?? 20)) warnings.push(`Only the first ${spec.maxItems ?? 20} ${humanize(key)} were kept.`);
      continue;
    }
    if (spec.type === 'number') {
      let num: number | null = null;
      if (typeof value === 'number' && Number.isFinite(value)) num = value;
      else if (typeof value === 'string' && /^-?[\d,]+(\.\d+)?$/.test(value.trim().replace(/^(rs\.?|inr|₹)\s*/i, ''))) {
        num = Number(value.trim().replace(/^(rs\.?|inr|₹)\s*/i, '').replace(/,/g, ''));
      } else {
        originals[key] = String(value).slice(0, 80);
        notes[key] = `"${String(value).slice(0, 40)}" is not a number.`;
        warnings.push(`${humanize(key)} was not a number and was left empty.`);
      }
      if (num !== null && spec.range && (!Number.isInteger(num) || num < spec.range[0] || num > spec.range[1])) {
        originals[key] = String(num);
        notes[key] = `Printed as ${num}; must be a whole number of years from ${spec.range[0]} to ${spec.range[1]}.`;
        warnings.push(`${humanize(key)} (${num}) is not a whole number of years from ${spec.range[0]} to ${spec.range[1]} and was left empty.`);
        num = null;
      }
      data[key] = num;
    } else if (spec.type === 'object') {
      const ok = typeof value === 'object' && !Array.isArray(value);
      data[key] = ok ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k, v]) => /^[a-z0-9_]{1,60}$/.test(k) && (typeof v === 'string' || typeof v === 'number')).slice(0, 50)) : {};
      if (!ok) warnings.push(`${humanize(key)} was not a list of details and was left empty.`);
    } else if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value).trim().slice(0, 500);
      if (spec.values) {
        const listed = normaliseListValue(key, text, spec);
        if (listed !== text) originals[key] = text.slice(0, 80);
        if (!listed) {
          notes[key] = `The PDF says "${text.slice(0, 40)}", which is not one of: ${spec.values.join(', ')}. Choose the right one.`;
          warnings.push(`${humanize(key)} "${text.slice(0, 40)}" is not one of: ${spec.values.join(', ')}. It was left empty; choose it in the form.`);
        }
        data[key] = listed;
      } else {
        data[key] = text;
        if (spec.type === 'date' && !DATE.test(text)) {
          originals[key] = text.slice(0, 80);
          notes[key] = `Printed as "${text.slice(0, 40)}", not a full date.`;
          data[key] = null;
          warnings.push(`${humanize(key)} is not a full date (YYYY-MM-DD); check it.`);
        }
      }
    } else {
      data[key] = null;
      warnings.push(`${humanize(key)} had an unexpected format and was left empty.`);
    }
  }

  if (typeof data.customer_mobile === 'string') {
    if (/[x*]/i.test(data.customer_mobile)) warnings.push('The customer mobile number is masked in the document; enter it in full in the form.');
    else if (!/^[6-9]\d{9}$/.test(data.customer_mobile)) warnings.push('customer mobile is not a 10-digit Indian mobile number; check it.');
  }

  let sourcePages: Record<string, number> | null = null;
  const sp = input._source_pages;
  if (sp && typeof sp === 'object' && !Array.isArray(sp)) {
    sourcePages = {};
    for (const [key, page] of Object.entries(sp as Record<string, unknown>)) {
      if (key in schema && data[key] !== null && Number.isInteger(page) && (page as number) >= 1 && (page as number) <= processedPages) sourcePages[key] = page as number;
    }
    if (!Object.keys(sourcePages).length) sourcePages = null;
  }

  const missingFields = Object.entries(data)
    .filter(([key, value]) => value === null || (schema[key].type === 'object' && Object.keys(value as object).length === 0) || (schema[key].type === 'list' && (value as unknown[]).length === 0))
    .map(([key]) => key);
  return { insuranceType: detected, result: { ai_data: data, sourcePages, missingFields, warnings, originals, notes } };
};
