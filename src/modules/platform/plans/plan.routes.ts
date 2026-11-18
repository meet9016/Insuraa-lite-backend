/**
 * Routes for plan management, mounted at /api/v1/platform/plans (super admin only).
 * POST /:id/apply-credits { apply }: gives the plan's current policy credits to the clients
 * already on it (apply: false = preview only).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as PlanController from './plan.controller.js';
import { applyCreditsSchema, createPlanSchema, updatePlanSchema } from './plan.validation.js';

const router = Router();

router.get('/', asyncHandler(PlanController.list));
router.post('/', validate({ body: createPlanSchema }), asyncHandler(PlanController.create));
router.patch('/:id', validate({ body: updatePlanSchema }), asyncHandler(PlanController.update));
router.post('/:id/apply-credits', validate({ body: applyCreditsSchema }), asyncHandler(PlanController.applyCredits));

export const planRoutes = router;
