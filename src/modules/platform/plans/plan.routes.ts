/**
 * Routes for plan management, mounted at /api/v1/platform/plans (super admin only).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as PlanController from './plan.controller.js';
import { createPlanSchema, updatePlanSchema } from './plan.validation.js';

const router = Router();

router.get('/', asyncHandler(PlanController.list));
router.post('/', validate({ body: createPlanSchema }), asyncHandler(PlanController.create));
router.patch('/:id', validate({ body: updatePlanSchema }), asyncHandler(PlanController.update));

export const planRoutes = router;
