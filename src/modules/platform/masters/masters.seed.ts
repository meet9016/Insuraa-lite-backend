/**
 * Built-in master data: Indian insurer groups, legal insurers (with common printed variants as
 * aliases) and insurance types with sub-types. ensureMasters() inserts what is missing (by code);
 * it never changes or re-adds a record a Super Admin has edited or deactivated, so it is safe to
 * run on every start. Sub-type codes are the values policies already store (e.g. Health "Single").
 */
import { CatalogInsurer, ICatalogInsurer, InsuranceTypeMaster, InsurerGroup, IInsuranceTypeMaster, InsurerCategory } from './masters.model.js';

const GROUPS: [string, string][] = [
  ['HDFC', 'HDFC'], ['ICICI', 'ICICI'], ['SBI', 'SBI'], ['BAJAJ', 'Bajaj'], ['TATA', 'Tata'], ['ADITYA_BIRLA', 'Aditya Birla'],
  ['RELIANCE', 'Reliance'], ['KOTAK', 'Kotak'], ['FUTURE_GENERALI', 'Future Generali'], ['SHRIRAM', 'Shriram'], ['EDELWEISS', 'Edelweiss'],
];

type Seed = [code: string, display: string, legal: string, category: InsurerCategory, group: string | null, aliases: string[]];
const INSURERS: Seed[] = [
  ['HDFC_LIFE', 'HDFC Life', 'HDFC Life Insurance Company Limited', 'Life', 'HDFC', ['HDFC Standard Life Insurance', 'Exide Life Insurance']],
  ['HDFC_ERGO', 'HDFC ERGO', 'HDFC ERGO General Insurance Company Limited', 'General', 'HDFC', ['HDFC ERGO Health Insurance', 'Apollo Munich Health Insurance']],
  ['ICICI_PRU_LIFE', 'ICICI Prudential Life', 'ICICI Prudential Life Insurance Company Limited', 'Life', 'ICICI', ['ICICI Pru Life']],
  ['ICICI_LOMBARD', 'ICICI Lombard', 'ICICI Lombard General Insurance Company Limited', 'General', 'ICICI', ['ICICI']],
  ['SBI_LIFE', 'SBI Life', 'SBI Life Insurance Company Limited', 'Life', 'SBI', []],
  ['SBI_GENERAL', 'SBI General', 'SBI General Insurance Company Limited', 'General', 'SBI', []],
  ['BAJAJ_LIFE', 'Bajaj Allianz Life', 'Bajaj Allianz Life Insurance Company Limited', 'Life', 'BAJAJ', ['Bajaj Life Insurance']],
  ['BAJAJ_GENERAL', 'Bajaj Allianz General', 'Bajaj Allianz General Insurance Company Limited', 'General', 'BAJAJ', ['Bajaj General Insurance']],
  ['TATA_AIA_LIFE', 'Tata AIA Life', 'Tata AIA Life Insurance Company Limited', 'Life', 'TATA', []],
  ['TATA_AIG', 'Tata AIG', 'Tata AIG General Insurance Company Limited', 'General', 'TATA', []],
  ['ABSL_LIFE', 'Aditya Birla Sun Life', 'Aditya Birla Sun Life Insurance Company Limited', 'Life', 'ADITYA_BIRLA', ['Birla Sun Life Insurance']],
  ['ABHI', 'Aditya Birla Health', 'Aditya Birla Health Insurance Company Limited', 'Health', 'ADITYA_BIRLA', ['ABHICL']],
  ['RELIANCE_LIFE', 'Reliance Nippon Life', 'Reliance Nippon Life Insurance Company Limited', 'Life', 'RELIANCE', ['Nippon India Life Insurance']],
  ['RELIANCE_GENERAL', 'Reliance General', 'Reliance General Insurance Company Limited', 'General', 'RELIANCE', []],
  ['KOTAK_LIFE', 'Kotak Life', 'Kotak Mahindra Life Insurance Company Limited', 'Life', 'KOTAK', ['Kotak Life Insurance']],
  ['KOTAK_GENERAL', 'Kotak General', 'Kotak Mahindra General Insurance Company Limited', 'General', 'KOTAK', ['Zurich Kotak General Insurance']],
  ['FG_LIFE', 'Future Generali Life', 'Future Generali India Life Insurance Company Limited', 'Life', 'FUTURE_GENERALI', ['Generali Central Life Insurance']],
  ['FG_GENERAL', 'Future Generali General', 'Future Generali India Insurance Company Limited', 'General', 'FUTURE_GENERALI', ['Generali Central Insurance']],
  ['SHRIRAM_LIFE', 'Shriram Life', 'Shriram Life Insurance Company Limited', 'Life', 'SHRIRAM', []],
  ['SHRIRAM_GENERAL', 'Shriram General', 'Shriram General Insurance Company Limited', 'General', 'SHRIRAM', []],
  ['EDELWEISS_LIFE', 'Edelweiss Life', 'Edelweiss Tokio Life Insurance Company Limited', 'Life', 'EDELWEISS', ['Edelweiss Life Insurance']],
  ['ZUNO', 'Zuno General', 'Zuno General Insurance Limited', 'General', 'EDELWEISS', ['Edelweiss General Insurance']],
  ['LIC', 'LIC', 'Life Insurance Corporation of India', 'Life', null, []],
  ['MAX_LIFE', 'Axis Max Life', 'Axis Max Life Insurance Limited', 'Life', null, ['Max Life Insurance']],
  ['PNB_METLIFE', 'PNB MetLife', 'PNB MetLife India Insurance Company Limited', 'Life', null, []],
  ['CANARA_HSBC', 'Canara HSBC Life', 'Canara HSBC Life Insurance Company Limited', 'Life', null, []],
  ['BHARTI_AXA_LIFE', 'Bharti AXA Life', 'Bharti AXA Life Insurance Company Limited', 'Life', null, []],
  ['INDIAFIRST', 'IndiaFirst Life', 'IndiaFirst Life Insurance Company Limited', 'Life', null, []],
  ['STAR_HEALTH', 'Star Health', 'Star Health and Allied Insurance Company Limited', 'Health', null, ['Star Health Insurance']],
  ['CARE_HEALTH', 'Care Health', 'Care Health Insurance Limited', 'Health', null, ['Religare Health Insurance']],
  ['NIVA_BUPA', 'Niva Bupa', 'Niva Bupa Health Insurance Company Limited', 'Health', null, ['Max Bupa Health Insurance', 'Niva Bupa']],
  ['MANIPAL_CIGNA', 'ManipalCigna', 'ManipalCigna Health Insurance Company Limited', 'Health', null, ['Manipal Cigna Health Insurance']],
  ['GALAXY_HEALTH', 'Galaxy Health', 'Galaxy Health Insurance Company Limited', 'Health', null, []],
  ['NEW_INDIA', 'New India Assurance', 'The New India Assurance Company Limited', 'General', null, []],
  ['UNITED_INDIA', 'United India', 'United India Insurance Company Limited', 'General', null, []],
  ['ORIENTAL', 'Oriental Insurance', 'The Oriental Insurance Company Limited', 'General', null, []],
  ['NATIONAL', 'National Insurance', 'National Insurance Company Limited', 'General', null, []],
  ['GO_DIGIT', 'Go Digit', 'Go Digit General Insurance Limited', 'General', null, ['Digit Insurance']],
  ['ACKO', 'Acko', 'Acko General Insurance Limited', 'General', null, []],
  ['IFFCO_TOKIO', 'IFFCO Tokio', 'IFFCO Tokio General Insurance Company Limited', 'General', null, []],
  ['CHOLA_MS', 'Chola MS', 'Cholamandalam MS General Insurance Company Limited', 'General', null, []],
  ['ROYAL_SUNDARAM', 'Royal Sundaram', 'Royal Sundaram General Insurance Company Limited', 'General', null, []],
  ['UNIVERSAL_SOMPO', 'Universal Sompo', 'Universal Sompo General Insurance Company Limited', 'General', null, []],
  ['LIBERTY', 'Liberty General', 'Liberty General Insurance Limited', 'General', null, []],
  ['MAGMA', 'Magma General', 'Magma General Insurance Limited', 'General', null, ['Magma HDI General Insurance']],
];

type TypeSeed = Pick<IInsuranceTypeMaster, 'code' | 'name' | 'description' | 'formType' | 'category' | 'subTypeField' | 'aliases' | 'sortOrder' | 'subTypes'>;
const sub = (code: string, name: string, aliases: string[] = []) => ({ code, name, aliases, active: true });
const TYPES: TypeSeed[] = [
  { code: 'Health', name: 'Health Insurance', description: 'Hospitalisation and medical cover.', formType: 'Health', category: null, subTypeField: 'health_cover_type', aliases: ['Mediclaim', 'Medical Insurance'], sortOrder: 10,
    subTypes: [sub('Single', 'Individual Health', ['Individual']), sub('Floater', 'Family Floater', ['Family Floater']), sub('Senior Citizen', 'Senior Citizen Health', ['Senior Citizen']), sub('Group', 'Group Health', ['Group Mediclaim'])] },
  { code: 'Motor', name: 'Motor Insurance', description: 'Private, two-wheeler and commercial vehicles.', formType: 'Motor', category: null, subTypeField: 'vehicle_category', aliases: ['Vehicle Insurance', 'Car Insurance', 'Bike Insurance'], sortOrder: 20,
    subTypes: [sub('Two Wheeler', 'Two Wheeler', ['Bike', 'Scooter']), sub('Private Car', 'Four Wheeler (Private Car)', ['Four Wheeler', 'Car']), sub('Goods Carrying Vehicle', 'Commercial Vehicle — Goods', ['GCV']), sub('Passenger Carrying Vehicle', 'Commercial Vehicle — Passenger', ['PCV']), sub('Miscellaneous / Special Vehicle', 'Special Vehicle', ['Misc D'])] },
  { code: 'Life', name: 'Life Insurance', description: 'Term, savings and investment plans.', formType: 'Life', category: null, subTypeField: 'life_plan_category', aliases: ['Term Insurance', 'Term Plan'], sortOrder: 30,
    subTypes: [sub('Term', 'Term'), sub('Endowment', 'Endowment'), sub('ULIP', 'ULIP', ['Unit Linked']), sub('Money Back', 'Money Back'), sub('Pension', 'Pension / Annuity', ['Annuity']), sub('Whole Life', 'Whole Life')] },
  { code: 'PersonalAccident', name: 'Personal Accident', description: 'Accidental death and disability cover.', formType: 'Other', category: 'Personal Accident', subTypeField: null, aliases: ['PA', 'Accident Insurance'], sortOrder: 40, subTypes: [] },
  { code: 'Travel', name: 'Travel Insurance', description: 'Domestic and international travel.', formType: 'Travel', category: null, subTypeField: null, aliases: [], sortOrder: 50, subTypes: [] },
  { code: 'Home', name: 'Home Insurance', description: 'Building and contents.', formType: 'Home', category: null, subTypeField: null, aliases: ['Householder'], sortOrder: 60, subTypes: [] },
  // Fire and Marine have their own entries so clients can pick them directly (built on the Other form).
  { code: 'Fire', name: 'Fire Insurance', description: 'Shops, offices, factories and buildings against fire.', formType: 'Other', category: 'Fire', subTypeField: null, aliases: ['Fire and Special Perils', 'Standard Fire', 'Shopkeeper'], sortOrder: 64, subTypes: [] },
  { code: 'Marine', name: 'Marine Insurance', description: 'Goods in transit by sea, road, rail or air.', formType: 'Other', category: 'Marine', subTypeField: null, aliases: ['Marine Cargo', 'Transit Insurance'], sortOrder: 66, subTypes: [] },
  { code: 'Commercial', name: 'Commercial Insurance', description: 'Business, fire, marine and liability covers.', formType: 'Commercial', category: null, subTypeField: null, aliases: ['SME Insurance'], sortOrder: 70, subTypes: [] },
  { code: 'Other', name: 'Other Insurance', description: 'Anything else (fire, marine, cyber, ...).', formType: 'Other', category: null, subTypeField: 'policy_category', aliases: [], sortOrder: 90,
    subTypes: ['Fire', 'Marine', 'Burglary', 'Liability', 'Engineering', 'Crop', 'Cyber', 'Other'].map((c) => sub(c, c)) },
];

let done: Promise<void> | null = null;

/** Adds the built-in groups, insurers and types that are missing (once per process). */
export const ensureMasters = (): Promise<void> => {
  done ??= (async () => {
    const groups = await InsurerGroup.find({}).select('code').lean();
    const haveGroups = new Set(groups.map((g) => g.code));
    for (const [code, name] of GROUPS) if (!haveGroups.has(code)) await InsurerGroup.create({ code, name, source: 'system' }).catch(() => undefined);
    const groupIds = new Map((await InsurerGroup.find({}).select('code').lean()).map((g) => [g.code, g._id]));
    const haveInsurers = new Set((await CatalogInsurer.find({}).select('code').lean()).map((i) => i.code));
    for (const [code, displayName, legalName, category, group, aliases] of INSURERS) {
      if (haveInsurers.has(code)) continue;
      // A key already used by another record (a Super Admin added it) is skipped, not forced.
      await CatalogInsurer.create({ code, displayName, legalName, category, groupId: group ? (groupIds.get(group) ?? null) : null, aliases, source: 'system' } as Partial<ICatalogInsurer>).catch(() => undefined);
    }
    const haveTypes = new Set((await InsuranceTypeMaster.find({}).select('code').lean()).map((t) => t.code));
    for (const t of TYPES) if (!haveTypes.has(t.code)) await InsuranceTypeMaster.create({ ...t, source: 'system' }).catch(() => undefined);
  })().catch((error) => {
    done = null;
    throw error;
  });
  return done;
};

/** Test helper: forget that the defaults were added (a fresh database). */
export const resetMastersSeedForTests = () => {
  done = null;
};
