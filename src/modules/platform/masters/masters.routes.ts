/**
 * Platform masters for the Super Admin (/api/v1/platform/masters, behind requirePlatform):
 *   GET/POST /groups, PATCH /groups/:id
 *   GET/POST /insurers (?groupId=&search=&active=), PATCH /insurers/:id
 *   GET/POST /insurance-types, PATCH /insurance-types/:id
 *   POST /insurers/match { name }  how a printed name resolves (for checking aliases)
 * Nothing is deleted: records are deactivated.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as C from './masters.controller.js';
import { groupSchema, groupUpdateSchema, insurerSchema, insurerUpdateSchema, matchInsurerSchema, typeSchema, typeUpdateSchema } from './masters.validation.js';

const router = Router();

router.get('/groups', asyncHandler(C.listGroups));
router.post('/groups', validate({ body: groupSchema }), asyncHandler(C.createGroup));
router.patch('/groups/:id', validate({ body: groupUpdateSchema }), asyncHandler(C.updateGroup));
router.get('/insurers', asyncHandler(C.listInsurers));
router.post('/insurers/match', validate({ body: matchInsurerSchema }), asyncHandler(C.match));
router.post('/insurers', validate({ body: insurerSchema }), asyncHandler(C.createInsurer));
router.patch('/insurers/:id', validate({ body: insurerUpdateSchema }), asyncHandler(C.updateInsurer));
router.get('/insurance-types', asyncHandler(C.listTypes));
router.post('/insurance-types', validate({ body: typeSchema }), asyncHandler(C.createType));
router.patch('/insurance-types/:id', validate({ body: typeUpdateSchema }), asyncHandler(C.updateType));

export const mastersRoutes = router;
