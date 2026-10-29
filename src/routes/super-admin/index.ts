import { Router } from 'express';
import { superAdminAuthRoutes } from './auth.route.js';
import { superAdminDashboardRoutes } from './dashboard.route.js';
import { superAdminUserRoutes } from './user.route.js';
import { superAdminCustomerRoutes } from './customer.route.js';
import { superAdminSystemRoutes } from './system.route.js';

const router = Router();

router.use('/auth', superAdminAuthRoutes);
router.use('/dashboard', superAdminDashboardRoutes);
router.use('/users', superAdminUserRoutes);
router.use('/customers', superAdminCustomerRoutes);
router.use('/system', superAdminSystemRoutes);

export const superAdminRoutes = router;

