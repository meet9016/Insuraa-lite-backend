import { Router } from 'express';
import { TenantController } from '../controllers/tenant.controller.js';
import { validate } from '../middlewares/validate.middleware.js';
import { authenticate, authorize } from '../middlewares/auth.middleware.js';
import { authRateLimiter } from '../middlewares/rateLimiter.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { registerTenantSchema } from '../validations/tenant.validation.js';
import { UserRole } from '../constants/roles.js';

const router = Router();

// Public: Register new tenant & trigger dynamic provisioning
router.post(
  '/register',
  authRateLimiter,
  validate({ body: registerTenantSchema }),
  asyncHandler(TenantController.registerTenant)
);

// Public / Authenticated: Check tenant provisioning status & progress
router.get(
  '/status/:tenantId',
  asyncHandler(TenantController.getTenantStatus)
);

// Super Admin Only: List all tenants & infrastructure details
router.get(
  '/',
  authenticate,
  authorize(UserRole.SUPER_ADMIN),
  asyncHandler(TenantController.listTenants)
);

// Super Admin Only: Retry failed provisioning
router.post(
  '/retry/:tenantId',
  authenticate,
  authorize(UserRole.SUPER_ADMIN),
  asyncHandler(TenantController.retryProvisioning)
);

// Super Admin Only: Delete tenant & tear down Atlas resources
router.delete(
  '/:tenantId',
  authenticate,
  authorize(UserRole.SUPER_ADMIN),
  asyncHandler(TenantController.deleteTenant)
);

export const tenantRoutes = router;

