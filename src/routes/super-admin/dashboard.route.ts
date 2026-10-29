import { Router } from 'express';
import { SuperAdminDashboardController } from '../../controllers/super-admin/dashboard/dashboard.controller.js';
import { authenticate, authorize } from '../../middlewares/auth.middleware.js';
import { UserRole } from '../../constants/roles.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

router.use(authenticate);
router.use(authorize(UserRole.SUPER_ADMIN));

router.get('/stats', asyncHandler(SuperAdminDashboardController.getStats));

export const superAdminDashboardRoutes = router;

