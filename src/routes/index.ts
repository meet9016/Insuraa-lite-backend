import { Router, Request, Response } from 'express';
import { authRoutes } from './auth.route.js';
import { userRoutes } from './user.route.js';
import { customerRoutes } from './customer.route.js';
import { tenantRoutes } from './tenant.route.js';
import { superAdminRoutes } from './super-admin/index.js';
import { ApiResponse } from '../utils/apiResponse.js';

const router = Router();

// Health check endpoint
router.get('/health', (_req: Request, res: Response) => {
  ApiResponse.success(res, 'Insuraa Lite Backend is healthy and running', {
    status: 'UP',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// Mount module routes
router.use('/v1/auth', authRoutes);
router.use('/v1/users', userRoutes);
router.use('/v1/customers', customerRoutes);
router.use('/v1/tenants', tenantRoutes);
router.use('/v1/super-admin', superAdminRoutes);

export default router;
