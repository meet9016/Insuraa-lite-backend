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
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as InsurerController from './insurer.controller.js';
import { insurerNameSchema } from './insurer.validation.js';

const router = Router();
router.get('/', requirePermission('policies.read'), asyncHandler(InsurerController.list));
router.post('/', requirePermission('policies.create'), validate({ body: insurerNameSchema }), asyncHandler(InsurerController.addCompany));
router.post('/:id/plans', requirePermission('policies.create'), validate({ body: insurerNameSchema }), asyncHandler(InsurerController.addPlan));
router.delete('/:id', requirePermission('policies.delete'), asyncHandler(InsurerController.removeCompany));
router.delete('/:id/plans/:planId', requirePermission('policies.delete'), asyncHandler(InsurerController.removePlan));

export const insurerRoutes = router;
