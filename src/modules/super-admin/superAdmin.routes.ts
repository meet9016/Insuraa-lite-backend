/**
 * The super admin router, mounted at /api/v1/platform behind requirePlatform (routes/index.ts).
 *
 * Groups the platform modules under one prefix: dashboard and system info here, plus
 * tenants, plans, users, provisioning jobs, Atlas organizations, staff (Insuraa's sales team and
 * client assignment) and the sales overview from modules/platform/. Super admins only; the CRM
 * that staff also use is mounted separately (/api/v1/platform/crm, routes/index.ts).
 */
import { Router } from 'express';
import { asyncHandler } from '../../core/http/asyncHandler.js';
import { tenantRoutes } from '../platform/tenants/tenant.routes.js';
import { planRoutes } from '../platform/plans/plan.routes.js';
import { mastersRoutes } from '../platform/masters/masters.routes.js';
import { userRoutes } from '../platform/users/user.routes.js';
import { provisioningRoutes, atlasRoutes } from '../platform/atlas/atlasAdmin.routes.js';
import { staffRoutes } from '../platform/staff/staff.routes.js';
import * as CrmController from '../platform/crm/crm.controller.js';
import { overviewQuery } from '../platform/crm/crm.validation.js';
import { validate } from '../../core/middlewares/validate.middleware.js';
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
router.use('/staff', staffRoutes);
router.get('/sales-overview', validate({ query: overviewQuery }), asyncHandler(CrmController.salesOverview));

export const superAdminRoutes = router;
