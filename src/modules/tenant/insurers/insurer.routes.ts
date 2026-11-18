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
 * Company master (Phase 3):
 *   GET    /?all=true                entries incl. inactive, with catalogue insurer / group / usage   policies.read
 *   GET    /catalog                  the platform catalogue of legal insurers and groups              policies.read
 *   POST   /match       { name }     how a printed name resolves                                      policies.read
 *   POST   /from-catalog { catalogInsurerId }  add a catalogue insurer to the list                   policies.create
 *   PATCH  /:id                      rename, aliases, active, link to a legal insurer                 settings.manage
 *   POST   /:id/merge   { intoId }   merge a duplicate entry into another (moves its policies)        settings.manage
 */
import { RequestHandler, Router } from 'express';
import { ApiError } from '../../../core/http/apiError.js';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as InsurerController from './insurer.controller.js';
import { fromCatalogSchema, insurerNameSchema, matchNameSchema, mergeCompanySchema, updateCompanySchema } from './insurer.validation.js';

const router = Router();
// Agents hold policies.create only to upload policy PDFs; the company's insurer list stays with its
// staff (a policy saved from an agent's upload can still name a new insurer: policy.service.ts).
const staffOnly: RequestHandler = (req, _res, next) => (req.membership?.role === 'agent' ? next(ApiError.forbidden('Agents cannot change the insurer list.', 'ROLE_REQUIRED')) : next());
router.get('/', requirePermission('policies.read'), asyncHandler(InsurerController.listAll));
router.get('/catalog', requirePermission('policies.read'), asyncHandler(InsurerController.catalog));
router.post('/match', requirePermission('policies.read'), validate({ body: matchNameSchema }), asyncHandler(InsurerController.match));
router.post('/from-catalog', staffOnly, requirePermission('policies.create'), validate({ body: fromCatalogSchema }), asyncHandler(InsurerController.addFromCatalog));
router.patch('/:id', requirePermission('settings.manage'), validate({ body: updateCompanySchema }), asyncHandler(InsurerController.update));
router.post('/:id/merge', requirePermission('settings.manage'), validate({ body: mergeCompanySchema }), asyncHandler(InsurerController.merge));
router.post('/', staffOnly, requirePermission('policies.create'), validate({ body: insurerNameSchema }), asyncHandler(InsurerController.addCompany));
router.post('/:id/plans', staffOnly, requirePermission('policies.create'), validate({ body: insurerNameSchema }), asyncHandler(InsurerController.addPlan));
router.delete('/:id', requirePermission('policies.delete'), asyncHandler(InsurerController.removeCompany));
router.delete('/:id/plans/:planId', requirePermission('policies.delete'), asyncHandler(InsurerController.removePlan));

export const insurerRoutes = router;
