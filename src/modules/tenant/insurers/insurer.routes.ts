/**
 * The company's own insurance companies and their plans (/api/v1/app/insurers), behind
 * tenantContext(). Used by Settings and by the policy form ("Select company", then "Company plan"
 * filtered by that company). Names are matched case- and punctuation-insensitively (insurerKey /
 * planKey): adding "CARE HEALTH INSURANCE LTD." when "Care Health Insurance" exists is refused as a
 * duplicate. Saving a policy can also add the company / plan read from its PDF (insurer.lookup.ts).
 *
 *   GET    /                         companies with their plans        policies.read
 *   POST   /            { name }     add a company                     policies.create
 *   POST   /:id/plans   { name }     add a plan to a company           policies.create
 *   DELETE /:id                      remove an unused company          policies.delete
 *   DELETE /:id/plans/:planId        remove an unused plan             policies.delete
 */
import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { ApiError } from '../../../core/http/apiError.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import { insurerKey, planKey } from './insurer.model.js';
import { findCompanyByName, findPlanByName } from './insurer.lookup.js';

const nameSchema = z.object({ name: z.string().trim().min(2, 'Enter at least 2 characters').max(120) }).strict();
const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);
const validId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound('Not found');
  return new Types.ObjectId(id);
};
const duplicate = (error: unknown, message: string) => {
  if ((error as { code?: number }).code === 11000) throw ApiError.conflict(message, 'DUPLICATE');
  throw error;
};

export class InsurerService {
  static async list() {
    const { InsuranceCompany, CompanyPlan } = tenantModels();
    const [companies, plans] = await Promise.all([InsuranceCompany.find({}).sort({ name: 1 }).lean(), CompanyPlan.find({}).sort({ name: 1 }).lean()]);
    return companies.map((c) => ({
      id: c._id.toString(),
      name: c.name,
      plans: plans.filter((p) => p.companyId.equals(c._id)).map((p) => ({ id: p._id.toString(), name: p.name })),
    }));
  }

  static async addCompany(name: string, by: Types.ObjectId) {
    const { InsuranceCompany } = tenantModels();
    if (await findCompanyByName(name)) throw ApiError.conflict('This insurance company is already in your list.', 'DUPLICATE');
    const doc = await InsuranceCompany.create({ name, key: insurerKey(name), createdBy: by }).catch((e) => duplicate(e, 'This insurance company is already in your list.'));
    return { id: doc!._id.toString(), name: doc!.name, plans: [] };
  }

  static async addPlan(companyId: string, name: string, by: Types.ObjectId) {
    const { InsuranceCompany, CompanyPlan } = tenantModels();
    const company = await InsuranceCompany.findById(validId(companyId)).lean();
    if (!company) throw ApiError.notFound('Insurance company not found');
    if (await findPlanByName(company._id, name)) throw ApiError.conflict(`This plan is already in ${company.name}'s list.`, 'DUPLICATE');
    const plan = await CompanyPlan.create({ companyId: company._id, name, key: planKey(name), createdBy: by }).catch((e) => duplicate(e, `This plan is already in ${company.name}'s list.`));
    return { id: plan!._id.toString(), name: plan!.name, companyId: company._id.toString() };
  }

  static async removeCompany(id: string) {
    const { InsuranceCompany, CompanyPlan, Policy } = tenantModels();
    const _id = validId(id);
    if (await Policy.exists({ insuranceCompanyId: _id })) throw ApiError.conflict('Policies use this insurance company; it cannot be removed.', 'IN_USE');
    await CompanyPlan.deleteMany({ companyId: _id });
    await InsuranceCompany.deleteOne({ _id });
  }

  static async removePlan(companyId: string, planId: string) {
    const { CompanyPlan, Policy } = tenantModels();
    const _id = validId(planId);
    if (await Policy.exists({ companyPlanId: _id })) throw ApiError.conflict('Policies use this plan; it cannot be removed.', 'IN_USE');
    await CompanyPlan.deleteOne({ _id, companyId: validId(companyId) });
  }
}

const router = Router();
router.get('/', requirePermission('policies.read'), asyncHandler(async (_req: Request, res: Response) => ApiResponse.success(res, 'Insurance companies', await InsurerService.list())));
router.post('/', requirePermission('policies.create'), validate({ body: nameSchema }), asyncHandler(async (req: Request, res: Response) => ApiResponse.created(res, 'Insurance company added', await InsurerService.addCompany(req.body.name, actor(req)))));
router.post('/:id/plans', requirePermission('policies.create'), validate({ body: nameSchema }), asyncHandler(async (req: Request, res: Response) => ApiResponse.created(res, 'Plan added', await InsurerService.addPlan(String(req.params.id), req.body.name, actor(req)))));
router.delete('/:id', requirePermission('policies.delete'), asyncHandler(async (req: Request, res: Response) => {
  await InsurerService.removeCompany(String(req.params.id));
  ApiResponse.success(res, 'Insurance company removed', null);
}));
router.delete('/:id/plans/:planId', requirePermission('policies.delete'), asyncHandler(async (req: Request, res: Response) => {
  await InsurerService.removePlan(String(req.params.id), String(req.params.planId));
  ApiResponse.success(res, 'Plan removed', null);
}));

export const insurerRoutes = router;
