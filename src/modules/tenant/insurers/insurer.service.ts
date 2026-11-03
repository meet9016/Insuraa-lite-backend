/**
 * The company's own insurance companies and their plans, in the tenant's database
 * (tenantModels()). Names are matched case- and punctuation-insensitively (insurerKey / planKey,
 * see insurer.lookup.ts); a company or plan that a policy uses cannot be removed.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { insurerKey, planKey } from './insurer.model.js';
import { findCompanyByName, findPlanByName } from './insurer.lookup.js';

const validId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound('Not found');
  return new Types.ObjectId(id);
};

const duplicate = (error: unknown, message: string) => {
  if ((error as { code?: number }).code === 11000) throw ApiError.conflict(message, 'DUPLICATE');
  throw error;
};

export const list = async () => {
  const { InsuranceCompany, CompanyPlan } = tenantModels();
  const [companies, plans] = await Promise.all([InsuranceCompany.find({}).sort({ name: 1 }).lean(), CompanyPlan.find({}).sort({ name: 1 }).lean()]);
  return companies.map((c) => ({
    id: c._id.toString(),
    name: c.name,
    plans: plans.filter((p) => p.companyId.equals(c._id)).map((p) => ({ id: p._id.toString(), name: p.name })),
  }));
};

export const addCompany = async (name: string, by: Types.ObjectId) => {
  const { InsuranceCompany } = tenantModels();
  if (await findCompanyByName(name)) throw ApiError.conflict('This insurance company is already in your list.', 'DUPLICATE');
  const doc = await InsuranceCompany.create({ name, key: insurerKey(name), createdBy: by }).catch((e) => duplicate(e, 'This insurance company is already in your list.'));
  return { id: doc!._id.toString(), name: doc!.name, plans: [] };
};

export const addPlan = async (companyId: string, name: string, by: Types.ObjectId) => {
  const { InsuranceCompany, CompanyPlan } = tenantModels();
  const company = await InsuranceCompany.findById(validId(companyId)).lean();
  if (!company) throw ApiError.notFound('Insurance company not found');
  if (await findPlanByName(company._id, name)) throw ApiError.conflict(`This plan is already in ${company.name}'s list.`, 'DUPLICATE');
  const plan = await CompanyPlan.create({ companyId: company._id, name, key: planKey(name), createdBy: by }).catch((e) => duplicate(e, `This plan is already in ${company.name}'s list.`));
  return { id: plan!._id.toString(), name: plan!.name, companyId: company._id.toString() };
};

export const removeCompany = async (id: string) => {
  const { InsuranceCompany, CompanyPlan, Policy } = tenantModels();
  const _id = validId(id);
  if (await Policy.exists({ insuranceCompanyId: _id })) throw ApiError.conflict('Policies use this insurance company; it cannot be removed.', 'IN_USE');
  await CompanyPlan.deleteMany({ companyId: _id });
  await InsuranceCompany.deleteOne({ _id });
};

export const removePlan = async (companyId: string, planId: string) => {
  const { CompanyPlan, Policy } = tenantModels();
  const _id = validId(planId);
  if (await Policy.exists({ companyPlanId: _id })) throw ApiError.conflict('Policies use this plan; it cannot be removed.', 'IN_USE');
  await CompanyPlan.deleteOne({ _id, companyId: validId(companyId) });
};
