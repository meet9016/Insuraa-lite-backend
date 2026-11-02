/**
 * Finding (and, when asked, adding) the company's own insurance companies and plans by name.
 *
 * Names are compared by their comparable form (insurerKey / planKey), always recomputed from the
 * stored name, so "ICICI Lombard", "ICICI LOMBARD GENERAL INSURANCE CO LTD" and "ICICI Lombard
 * General Insurance Company Limited" are the same company, and records saved before a change to the
 * comparison rules still match.
 *
 * ensureCompany / ensurePlan are used when a policy is saved with an insurance company or plan that
 * is not in the list yet (e.g. read from a policy PDF): the existing record is reused, otherwise it
 * is added. A unique index per comparable name stops two parallel saves from adding it twice.
 */
import { Types } from 'mongoose';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { insurerKey, planKey } from './insurer.model.js';

export interface NamedRecord {
  _id: Types.ObjectId;
  name: string;
}

export const findCompanyByName = async (name: string): Promise<NamedRecord | null> => {
  const { InsuranceCompany } = tenantModels();
  const key = insurerKey(name);
  const all = await InsuranceCompany.find({}).select('name key').lean();
  return all.find((c) => insurerKey(c.name) === key) ?? null;
};

export const findPlanByName = async (companyId: Types.ObjectId, name: string): Promise<NamedRecord | null> => {
  const { CompanyPlan } = tenantModels();
  const key = planKey(name);
  const all = await CompanyPlan.find({ companyId }).select('name key').lean();
  return all.find((p) => planKey(p.name) === key) ?? null;
};

const isDuplicate = (error: unknown) => (error as { code?: number }).code === 11000;

/** The insurance company with this name, added to the list when it is not there yet. */
export const ensureCompany = async (name: string, by: Types.ObjectId): Promise<NamedRecord & { added: boolean }> => {
  const existing = await findCompanyByName(name);
  if (existing) return { ...existing, added: false };
  const { InsuranceCompany } = tenantModels();
  try {
    const doc = await InsuranceCompany.create({ name: name.trim(), key: insurerKey(name), createdBy: by });
    return { _id: doc._id, name: doc.name, added: true };
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    const raced = await findCompanyByName(name);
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
