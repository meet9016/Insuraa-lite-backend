/**
 * The super admin router, mounted at /api/v1/platform behind requirePlatform (routes/index.ts).
 *
 * Groups the platform modules under one prefix: dashboard and system info here, plus
 * tenants, plans, users, provisioning jobs and Atlas organizations from modules/platform/.
 */
import { Router } from 'express';
import { asyncHandler } from '../../core/http/asyncHandler.js';
import { tenantRoutes } from '../platform/tenants/tenant.routes.js';
import { planRoutes } from '../platform/plans/plan.routes.js';
import { mastersRoutes } from '../platform/masters/masters.routes.js';
import { userRoutes } from '../platform/users/user.routes.js';
import { provisioningRoutes, atlasRoutes } from '../platform/atlas/atlasAdmin.routes.js';
import * as DashboardController from './dashboard.controller.js';

const router = Router();

router.get('/dashboard', asyncHandler(DashboardController.dashboard));
router.get('/system', asyncHandler(DashboardController.system));
router.use('/tenants', tenantRoutes);
router.use('/plans', planRoutes);
router.use('/masters', mastersRoutes);
router.use('/users', userRoutes);
router.use('/provisioning', provisioningRoutes);
router.use('/atlas', atlasRoutes);

export const superAdminRoutes = router;
