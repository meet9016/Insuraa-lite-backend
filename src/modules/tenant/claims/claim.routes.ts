/**
 * Routes for claims, mounted at /api/v1/app/claims behind tenantContext.
 * claims.read / create / update; status decisions (approve, reject, settle) additionally need
 * claims.decide, checked in ClaimService.changeStatus.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as ClaimController from './claim.controller.js';
import { createClaimSchema, updateClaimSchema, claimStatusSchema, listClaimsQuerySchema } from './claim.validation.js';

const router = Router();

router.get('/', requirePermission('claims.read'), validate({ query: listClaimsQuerySchema }), asyncHandler(ClaimController.list));
router.get('/:id', requirePermission('claims.read'), asyncHandler(ClaimController.get));
router.post('/', requirePermission('claims.create'), validate({ body: createClaimSchema }), asyncHandler(ClaimController.create));
router.patch('/:id', requirePermission('claims.update'), validate({ body: updateClaimSchema }), asyncHandler(ClaimController.update));
router.post('/:id/status', requirePermission('claims.update'), validate({ body: claimStatusSchema }), asyncHandler(ClaimController.changeStatus));

export const claimRoutes = router;
