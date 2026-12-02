/**
 * Routes for family groups, mounted at /api/v1/app/family-groups behind tenantContext.
 * familyGroups.read to view, familyGroups.manage to change groups, members and their policies.
 * Agents have neither (a group shows every policy of the household).
 * Suggestions (POST /suggestions, GET /discover, GET /:id/suggestions) only read; nothing is linked
 * until the user confirms through the normal create / member / policy routes.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as FamilyGroupController from './familyGroup.controller.js';
import { assignPolicySchema, createFamilyGroupSchema, ignoreHouseholdSchema, peopleSuggestionsSchema, exportFamilyGroupsQuerySchema, listFamilyGroupsQuerySchema, memberSchema, primaryMemberSchema, suggestionsSchema, updateFamilyGroupSchema } from './familyGroup.validation.js';

const router = Router();
const canRead = requirePermission('familyGroups.read');
const canManage = requirePermission('familyGroups.manage');

router.get('/', canRead, validate({ query: listFamilyGroupsQuerySchema }), asyncHandler(FamilyGroupController.list));
router.get('/summary', canRead, asyncHandler(FamilyGroupController.summary));
router.get('/export', canRead, requirePermission('familyGroups.export'), validate({ query: exportFamilyGroupsQuerySchema }), asyncHandler(FamilyGroupController.exportCsv));
router.get('/discover', canRead, asyncHandler(FamilyGroupController.discover));
router.post('/discover/ignore', canManage, validate({ body: ignoreHouseholdSchema }), asyncHandler(FamilyGroupController.ignoreHousehold));
router.post('/suggestions', canRead, validate({ body: suggestionsSchema }), asyncHandler(FamilyGroupController.suggestions));
router.post('/people-suggestions', canRead, validate({ body: peopleSuggestionsSchema }), asyncHandler(FamilyGroupController.peopleSuggestions));
router.get('/options', canRead, asyncHandler(FamilyGroupController.options));
router.get('/:id', canRead, asyncHandler(FamilyGroupController.get));
router.get('/:id/suggestions', canRead, asyncHandler(FamilyGroupController.groupSuggestions));
router.post('/', canManage, validate({ body: createFamilyGroupSchema }), asyncHandler(FamilyGroupController.create));
router.patch('/:id', canManage, validate({ body: updateFamilyGroupSchema }), asyncHandler(FamilyGroupController.update));
router.delete('/:id', canManage, asyncHandler(FamilyGroupController.remove));
router.post('/:id/members', canManage, validate({ body: memberSchema }), asyncHandler(FamilyGroupController.addMember));
router.put('/:id/members/:memberId', canManage, validate({ body: memberSchema }), asyncHandler(FamilyGroupController.updateMember));
router.delete('/:id/members/:memberId', canManage, asyncHandler(FamilyGroupController.removeMember));
router.post('/:id/primary-member', canManage, validate({ body: primaryMemberSchema }), asyncHandler(FamilyGroupController.setPrimaryMember));
router.post('/:id/policies', canManage, validate({ body: assignPolicySchema }), asyncHandler(FamilyGroupController.assignPolicy));
router.delete('/:id/policies/:policyId', canManage, asyncHandler(FamilyGroupController.removePolicy));

export const familyGroupRoutes = router;
