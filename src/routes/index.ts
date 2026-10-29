import { Router, Request, Response } from 'express';
import { authRoutes } from '../modules/auth/auth.routes.js';
import { userRoutes } from '../modules/user/user.routes.js';
import { customerRoutes } from '../modules/customer/customer.routes.js';
import { policyRoutes } from '../modules/policy/policy.routes.js';
import { dashboardRoutes } from '../modules/dashboard/dashboard.routes.js';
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
router.use('/v1/policies', policyRoutes);
router.use('/v1/dashboard', dashboardRoutes);

export default router;

