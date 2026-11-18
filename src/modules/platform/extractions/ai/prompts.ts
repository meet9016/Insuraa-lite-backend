/**
 * Extraction prompt and field list, aligned with the policy form (FRD 8.2 "Policy Form Fields").
 *
 * ONE request reads the document AND decides its insurance type (the user does not choose it):
 * `detected_insurance_type` is one of Insuraa's types (Life, Health, Motor, Home, Travel,
 * Commercial, Other). Common fields apply to every policy; Life, Health and Motor have their own
 * extra fields; Home/Travel/Commercial/Other get the dynamic "other" fields. Only the fields of the
 * detected type are kept in the result (validateResult.ts).
 *
 * Rules carried over from the earlier PHP reader (Reactnewai.php): exact insurer and holder names,
 * never guess (null), plain numbers, YYYY-MM-DD dates, the Motor vehicle lists. Field names reuse the
 * PHP names where the meaning is the same.
 * The AI returns PRINTED values only: no calculated dates, terms, GST or totals, and list values
 * (payment mode, plan type, ...) in the document's own words. Normalising and every calculation
 * happen on the backend, deterministically (validateResult.ts, tenant/extractions/prefill.ts).
 */
export const INSURANCE_TYPES = ['Life', 'Health', 'Motor', 'Home', 'Travel', 'Commercial', 'Other'] as const;
export type InsuranceType = (typeof INSURANCE_TYPES)[number];

export type FieldType = 'string' | 'number' | 'date' | 'object' | 'list';
export interface FieldSpec {
  type: FieldType;
  /** Allowed values (after normalisation in validateResult.ts). */
  values?: readonly string[];
  /** Whole numbers in this range only (e.g. terms in years). */
  range?: [number, number];
  /** 'list': the fields of each item (an array of objects). */
  items?: Record<string, FieldSpec>;
  /** 'list': at most this many items are kept. */
  maxItems?: number;
}

const s: FieldSpec = { type: 'string' };
const n: FieldSpec = { type: 'number' };
const d: FieldSpec = { type: 'date' };
const years: FieldSpec = { type: 'number', range: [1, 100] };

export const PAYMENT_MODES = ['Yearly', 'Half Yearly', 'Quarterly', 'Monthly', 'Single'] as const;
export const CUSTOMER_PAYMENT_MODES = ['Cash', 'Online', 'Cheque', 'ECS'] as const;
export const PLAN_TYPES = ['Fresh', 'Renewal', 'Port'] as const;
export const GENDERS = ['Male', 'Female', 'Other'] as const;
const gender: FieldSpec = { type: 'string', values: GENDERS };

/** People covered by the policy, as printed (health / travel / personal accident; Life: lives assured). */
const INSURED_PERSONS: FieldSpec = {
  type: 'list',
  maxItems: 20,
  items: { name: s, gender, date_of_birth: d, age: { type: 'number', range: [0, 120] }, relationship: s },
};
/** Add-ons / riders / optional covers opted, with their premium when printed next to them. */
const ADDONS: FieldSpec = { type: 'list', maxItems: 30, items: { name: s, premium: n } };

/** Fields every policy has (FRD 8.2), in form order. */
export const COMMON_FIELDS: Record<string, FieldSpec> = {
  customer_name: s,
  customer_mobile: s,
  customer_email: s,
  customer_address: s,
  customer_pan: s,
  insurance_company_name: s,
  plan_name: s,
  policy_type: s,
  policy_number: s,
  plan_type: { type: 'string', values: PLAN_TYPES },
  payment_mode: { type: 'string', values: PAYMENT_MODES },
  customer_payment_mode: { type: 'string', values: CUSTOMER_PAYMENT_MODES },
  policy_login_date: d,
  policy_start_date: d,
  policy_end_date: d,
  policy_term: years,
  sum_assured: n,
  net_premium: n,
  base_premium: n,
  addon_premium: n,
  gst_amount: n,
  gst_percent: n,
  cgst_amount: n,
  sgst_amount: n,
  igst_amount: n,
  stamp_duty: n,
  total_premium: n,
  previous_insurer: s,
  previous_policy_number: s,
  issue_date: d,
  policyholder_date_of_birth: d,
  policyholder_gender: gender,
  nominee_name: s,
  nominee_relationship: s,
  intermediary_name: s,
  intermediary_code: s,
  intermediary_phone: s,
  tpa_name: s,
  insured_persons: INSURED_PERSONS,
  addons: ADDONS,
};

const MOTOR_CLASSES = [
  'Private Car', 'Commercial (truck / GCV)', 'Two Wheeler', 'Miscellaneous (JCB / Crane / Agriculture Tractor)', '3 wheeler loading Rickshaw Goods Carrying',
  '3 wheeler passenger Rickshaw up to 3+1 seater', '3 wheeler passenger Rickshaw above 5+ seater', 'Passenger carrying taxi', 'Passenger carrying maxi',
  'Passenger bus (Staff bus / School bus)', 'Passenger bus (Rout Bus)', 'Passenger carrying two wheeler',
] as const;

/** Extra fields per insurance type. Home, Travel, Commercial and Other share the dynamic fields. */
const OTHER_FIELDS: Record<string, FieldSpec> = {
  other_policy_type: s,
  policy_category: { type: 'string', values: ['Fire', 'Marine', 'Burglary', 'Travel', 'Home', 'Personal Accident', 'Liability', 'Engineering', 'Crop', 'Cyber', 'Other'] },
  additional_details: { type: 'object' },
};
export const TYPE_FIELDS: Record<InsuranceType, Record<string, FieldSpec>> = {
  Life: { insured_person_name: s, policy_premium_term: years, policy_premium_end_date: d, maturity_date: d, maturity_amount: n },
  Health: { health_cover_type: { type: 'string', values: ['Single', 'Floater', 'Group'] } },
  Motor: {
    motor_cover_type: { type: 'string', values: ['Package', 'Liability', 'Comprehensive', 'OD'] },
    class_of_vehicle: { type: 'string', values: MOTOR_CLASSES },
    vehicle_type: { type: 'string', values: ['New Vehicle', 'Old Vehicle'] },
    registration_number: s,
    make_model_variant: s,
    mfy_year_of_manufacture: s,
    engine_number: s,
    chasis_no: s,
    fuel_type: s,
    cubic_capacity: n,
    gross_vehicle_weight: n,
    seating_capacity: n,
    vehicle_value_idv: n,
    own_damage_premium: n,
    tp_premium: n,
    ncb_percent: n,
    cng_value: n,
    state_permit_start: d,
    state_permit_end: d,
    national_permit_start: d,
    national_permit_end: d,
    fitness_start: d,
    fitness_end: d,
    puc_start: d,
    puc_end: d,
    rc_start: d,
    rc_end: d,
    rto_tax_start: d,
    rto_tax_end: d,
  },
  Home: OTHER_FIELDS,
  Travel: OTHER_FIELDS,
  Commercial: OTHER_FIELDS,
  Other: OTHER_FIELDS,
};

/** All fields of a type (common first, then the type's own). Unknown type: common fields only. */
export const fieldsFor = (type: InsuranceType | null): Record<string, FieldSpec> => ({ ...COMMON_FIELDS, ...(type ? TYPE_FIELDS[type] : {}) });

const RULES = `RULES:
- Return ONLY one valid JSON object. No explanation, no markdown.
- Dates: YYYY-MM-DD. Numbers: plain numbers (no commas, no currency symbols).
- Return only values PRINTED in the document. Do not calculate or derive dates, terms, GST or totals. If a value is not printed, return null. Never guess.
- A field that does not apply to the detected insurance type => null.
- insurance_company_name: the insurer's name EXACTLY as printed (do not shorten, translate or invent).
- customer_name: policyholder / insured / proposer name EXACTLY as printed (not nominee, not agent, not insurer).
- customer_mobile: the policyholder's 10-digit Indian mobile number, digits only (remove +91, spaces, dashes); not the insurer/agent/helpline number. If it is masked in the document (e.g. XXXXXX5365), return it exactly as printed. If not present => null.
- customer_pan: the policyholder's / proposer's PAN (Permanent Account Number, 10 characters like ABCDE1234F) exactly as printed, also when partly masked; not the insurer's, agent's or a company's PAN; else null.
- customer_email / customer_address: the policyholder's, as printed (an email partly masked like DXXXXXX2@GMAIL.COM exactly as printed), else null.
- plan_name: the product / plan name as the insurer sells it (e.g. "Care Supreme", "Elevate"). If a product name AND a coded plan variant are both printed (e.g. Product Name "ELEVATE", Plan Name "Elevate_2A+2K_1_Year"), plan_name = the product name and policy_type = the variant. policy_type: the policy variant or product category as printed (e.g. "Individual", "Term Plan"), else null.
- plan_type: whether the policy is new, a renewal or ported, in the document's own words (e.g. "New", "Fresh", "Renewal", "Portability", "Port"), else null. Do not decide it from other sections.
- previous_insurer / previous_policy_number: the previous insurer and policy number as printed (e.g. in a "Portability details" or "Previous policy" section), else null.
- payment_mode: the PREMIUM PAYMENT FREQUENCY in the document's own words (e.g. "Yearly", "Annual", "Half Yearly", "Monthly", "Single Premium"), else null.
- customer_payment_mode: HOW THE CUSTOMER PAID, in the document's own words (e.g. "Cash", "Cheque", "NEFT", "UPI", "Online", "IPG", "ECS", "NACH"), else null. This is NOT the payment frequency, and "EMI" / "NON EMI" is not a payment method.
- policy_login_date: ONLY a date explicitly labelled as the login date (e.g. "Login Date", "Logged on"). Do NOT use the proposal, application, issue, receipt or start date. Else null.
- policy_start_date / policy_end_date: the printed policy period (start / end or expiry date).
- policy_term: the printed policy term in years, else null.
- sum_assured: the printed sum assured / sum insured.
- net_premium: the total premium before taxes as printed, INCLUDING add-ons / riders / optional covers (e.g. "Net Premium", "Basic Premium", "Premium" before GST), else null.
- base_premium: the plan's own premium line before add-ons, when a premium breakdown prints it separately (e.g. "Care Supreme | 26,641.13" above the add-on lines), else null.
- addon_premium: the add-on / rider / optional cover premium ONLY when printed as ONE total amount, else null. Do not add up the add-on lines yourself.
- gst_amount: the total GST / tax printed as ONE amount (e.g. "Goods & Services Tax (GST)", "Total Tax Payable", "GST"); 0 when printed as 0.00. cgst_amount / sgst_amount / igst_amount: the parts when printed separately. Do not add them up.
- gst_percent: only a printed GST rate, else null.
- stamp_duty: stamp duty only when printed as part of the premium total, else null.
- total_premium: the final amount paid as printed (e.g. "Total Premium", "Premium Paid", "Total").
- issue_date: the printed date of issue of the policy (e.g. "Date of Issue", "Issue Date"), else null. Not the start date.
- policyholder_date_of_birth / policyholder_gender: the policyholder's (proposer's), as printed, else null.
- nominee_name / nominee_relationship: the nominee as printed (first nominee if several), else null.
- intermediary_name / intermediary_code / intermediary_phone: the agent / broker / intermediary / IMD printed on the policy (name, licence or agent code, contact number), else null. Never the insurer's helpline.
- tpa_name: the TPA (third party administrator) if printed, else null.
- insured_persons: every person covered, as printed: [{"name", "gender" (Male|Female|Other as printed, e.g. "Third Gender" => Other), "date_of_birth" (YYYY-MM-DD), "age" (number as printed), "relationship" (as printed, e.g. Self, Spouse, Son, MEMBER)}]; [] when no list of insured persons is printed (e.g. Motor). Never invent a person.
- addons: every add-on / rider / optional cover OPTED on this policy, as printed: [{"name", "premium" (number when printed next to it, else null)}]; [] if none. Not the list of covers merely available in the product.
- "_source_pages": an object mapping each non-null field name to the page number (1-based) it was read from, when known.`;

const DETECT = `INSURANCE TYPE: decide "detected_insurance_type" from the document itself, one of:
- Life: term, endowment, money back, ULIP, whole life, pension / annuity, savings plans.
- Health: health / mediclaim, family floater, top-up / super top-up, critical illness, hospital cash.
- Motor: private car, two wheeler, commercial vehicle, any vehicle (own damage / third party).
- Home: home, householder, building / contents of a residence.
- Travel: domestic or overseas travel insurance.
- Commercial: business / SME cover: fire, marine, burglary, shopkeeper, liability, engineering, cyber, workmen compensation, group business covers.
- Other: anything else (e.g. personal accident, crop, pet).
If you cannot tell, use null.`;

const TYPE_LOGIC = `TYPE-SPECIFIC FIELDS (fill only those of the detected type):
LIFE:
- insured_person_name: the life assured, if different from the policyholder.
- policy_premium_term: the printed Premium Payment / Paying Term (PPT) in years, else null. Never assume it equals policy_term.
- policy_premium_end_date: the printed premium payment end / last premium due date, else null.
- maturity_date / maturity_amount: as printed, else null.
HEALTH:
- health_cover_type: the cover type in the document's own words (e.g. "Individual", "Floater", "Family Floater", "Group"), else null.
MOTOR:
- motor_cover_type: Package (OD+TP) | Liability (only TP) | Comprehensive (OD+TP with add-ons) | OD (only own damage) | null.
- class_of_vehicle: one of ${MOTOR_CLASSES.join(' | ')} | null.
- vehicle_type: New Vehicle (brand new / first registration) | Old Vehicle (renewal / previously registered) | null.
- own_damage_premium (OD) and tp_premium (TP) as printed, separately. Do not add them up.
- vehicle_value_idv: the printed IDV. sum_assured: null unless printed separately.
- Permit / fitness / PUC / RC / RTO tax start-end dates: only if mentioned, else null.
- fuel_type (as printed, e.g. Petrol, Diesel, CNG, Electric), cubic_capacity (CC), gross_vehicle_weight (GVW, kg), seating_capacity: as printed, else null.
HOME / TRAVEL / COMMERCIAL / OTHER:
- other_policy_type: the exact policy / product type as written (e.g. Fire & Special Perils, Marine Cargo, Burglary, Travel, Home, Personal Accident).
- policy_category: Fire | Marine | Burglary | Travel | Home | Personal Accident | Liability | Engineering | Crop | Cyber | Other.
- additional_details: other important key-value pairs of THIS policy (e.g. insured_location, risk_address, destination, travel_days, stock_value, building_value, occupation, business_name), snake_case keys, string or number values; {} if none.`;

const describeType = (spec: FieldSpec): string =>
  spec.type === 'list'
    ? `[{${Object.entries(spec.items ?? {}).map(([k, v]) => `"${k}": ${describeType(v)}`).join(', ')}}]`
    : spec.type === 'object'
      ? 'object'
      : spec.type === 'number'
        ? 'number|null'
        : 'string|null';

const structure = () => {
  const lines = [`"detected_insurance_type": ${INSURANCE_TYPES.map((t) => `"${t}"`).join('|')}|null`];
  const seen = new Set<string>();
  for (const [name, spec] of [...Object.entries(COMMON_FIELDS), ...INSURANCE_TYPES.flatMap((t) => Object.entries(TYPE_FIELDS[t]))]) {
    if (seen.has(name)) continue;
    seen.add(name);
    lines.push(`"${name}": ${describeType(spec)}`);
  }
  lines.push('"_source_pages": object');
  return `{\n${lines.join(',\n')}\n}`;
};

export interface PromptInput {
  /** Text of the processed pages (already limited), or null when the attached PDF must be read. */
  pages: { page: number; text: string }[] | null;
  processedPages: number;
  originalPages: number;
}

export const buildPrompt = ({ pages, processedPages, originalPages }: PromptInput): string => {
  const scope =
    originalPages > processedPages
      ? `Only the first ${processedPages} of ${originalPages} pages of the document are provided. Use only these pages.`
      : `The whole document (${processedPages} page(s)) is provided.`;
  const body = pages
    ? `TEXT TO PARSE (split by page; one printed line per line, " | " separates table columns, so a label and its value are on the same line):\n"""${pages.map((p) => `--- Page ${p.page} ---\n${p.text}`).join('\n\n')}"""`
    : 'The policy document pages are attached as a PDF file. Read the attached document, including any scanned or image content, and parse it.';
  return `You are a strict insurance policy parser for an Indian insurance agency.\n\n${DETECT}\n\n${RULES}\n\n${TYPE_LOGIC}\n\n${scope}\n\nJSON structure (exact keys):\n${structure()}\n\n${body}`;
};
