import { Router } from 'express';
import { SuperAdminSystemController } from '../../controllers/super-admin/system/system.controller.js';
import { authenticate, authorize } from '../../middlewares/auth.middleware.js';
import { UserRole } from '../../constants/roles.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

router.use(authenticate);
router.use(authorize(UserRole.SUPER_ADMIN));

router.get('/info', asyncHandler(SuperAdminSystemController.getSystemInfo));

export const superAdminSystemRoutes = router;

