/**
 * Finding (and, when asked, adding) the company's own insurance companies and plans by name.
 *
 * Names are compared by their comparable form (insurerKey / planKey), always recomputed from the
 * stored name, so "ICICI Lombard", "ICICI LOMBARD GENERAL INSURANCE CO LTD" and "ICICI Lombard
 * General Insurance Company Limited" are the same company, and records saved before a change to the
 * comparison rules still match.
 *
 * Company master (Phase 3): a name is also resolved through the platform catalogue
 * (platform/masters/masters.match.ts). When it is, with High confidence, one legal insurer, the
 * entry linked to that insurer is used ("HDFC Standard Life" finds the company's "HDFC Life"), so
 * naming variations never create duplicates; a new entry is linked to it. A name that only
 * resembles an insurer, or only names a group ("HDFC"), is never linked automatically.
 *
 * ensureCompany / ensurePlan are used when a policy is saved with an insurance company or plan that
 * is not in the list yet (e.g. read from a policy PDF): the existing record is reused, otherwise it
 * is added. A unique index per comparable name stops two parallel saves from adding it twice.
 */
import { Types } from 'mongoose';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { matchInsurer } from '../../platform/masters/masters.match.js';
import { CatalogInsurer } from '../../platform/masters/masters.model.js';
import { insurerKey, planKey } from './insurer.model.js';

export interface NamedRecord {
  _id: Types.ObjectId;
  name: string;
}

/** The company's entry with this name or alias (comparable form), else null. */
const byKey = async (name: string): Promise<NamedRecord | null> => {
  const { InsuranceCompany } = tenantModels();
  const key = insurerKey(name);
  const all = await InsuranceCompany.find({}).select('name aliases').lean();
  return all.find((c) => insurerKey(c.name) === key || (c.aliases ?? []).some((a) => insurerKey(a) === key)) ?? null;
};

/** The company's entry linked to this catalogue insurer, else null. */
export const findCompanyByCatalog = async (catalogInsurerId: Types.ObjectId): Promise<NamedRecord | null> =>
  tenantModels().InsuranceCompany.findOne({ catalogInsurerId }).select('name').lean();

export const findCompanyByName = async (name: string): Promise<NamedRecord | null> => {
  const own = await byKey(name);
  if (own) return own;
  const match = await matchInsurer(name);
  return match.insurer ? findCompanyByCatalog(new Types.ObjectId(match.insurer.id)) : null;
};

export const findPlanByName = async (companyId: Types.ObjectId, name: string): Promise<NamedRecord | null> => {
  const { CompanyPlan } = tenantModels();
  const key = planKey(name);
  const all = await CompanyPlan.find({ companyId }).select('name key').lean();
  return all.find((p) => planKey(p.name) === key) ?? null;
};

const isDuplicate = (error: unknown) => (error as { code?: number }).code === 11000;

/**
 * The insurance company with this name, added to the list when it is not there yet.
 * catalogInsurerId: the legal insurer the user confirmed (PDF review); otherwise only a High
 * confidence catalogue match is linked.
 */
export const ensureCompany = async (name: string, by: Types.ObjectId, catalogInsurerId?: string | null, source: 'manual' | 'pdf' = 'pdf'): Promise<NamedRecord & { added: boolean }> => {
  let linkTo: Types.ObjectId | null = null;
  if (catalogInsurerId && Types.ObjectId.isValid(catalogInsurerId)) {
    const exists = await CatalogInsurer.exists({ _id: catalogInsurerId, active: true });
    if (exists) linkTo = new Types.ObjectId(catalogInsurerId);
  }
  if (!linkTo) {
    const match = await matchInsurer(name);
    if (match.insurer) linkTo = new Types.ObjectId(match.insurer.id);
  }
  if (linkTo) {
    const linked = await findCompanyByCatalog(linkTo);
    if (linked) return { ...linked, added: false };
  }
  const existing = await byKey(name);
  if (existing) {
    // Link an unlinked entry to the confirmed insurer (never re-link one already linked elsewhere).
    if (linkTo) await tenantModels().InsuranceCompany.updateOne({ _id: existing._id, catalogInsurerId: null }, { $set: { catalogInsurerId: linkTo } }).catch(() => undefined);
    return { ...existing, added: false };
  }
  const { InsuranceCompany } = tenantModels();
  try {
    const doc = await InsuranceCompany.create({ name: name.trim(), key: insurerKey(name), catalogInsurerId: linkTo, source, createdBy: by });
    return { _id: doc._id, name: doc.name, added: true };
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    const raced = (linkTo && (await findCompanyByCatalog(linkTo))) || (await byKey(name));
    if (!raced) throw error;
    return { ...raced, added: false };
  }
};

/** The plan with this name of that insurance company, added when it is not there yet. */
export const ensurePlan = async (companyId: Types.ObjectId, name: string, by: Types.ObjectId): Promise<NamedRecord & { added: boolean }> => {
  const existing = await findPlanByName(companyId, name);
  if (existing) return { ...existing, added: false };
  const { CompanyPlan } = tenantModels();
  try {
    const doc = await CompanyPlan.create({ companyId, name: name.trim(), key: planKey(name), createdBy: by });
    return { _id: doc._id, name: doc.name, added: true };
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    const raced = await findPlanByName(companyId, name);
    if (!raced) throw error;
    return { ...raced, added: false };
  }
};
