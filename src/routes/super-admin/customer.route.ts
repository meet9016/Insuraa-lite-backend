import { Router } from 'express';
import { SuperAdminCustomerController } from '../../controllers/super-admin/customer/customer.controller.js';
import { authenticate, authorize } from '../../middlewares/auth.middleware.js';
import { UserRole } from '../../constants/roles.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

router.use(authenticate);
router.use(authorize(UserRole.SUPER_ADMIN));

router.get('/', asyncHandler(SuperAdminCustomerController.getAllCustomers));

export const superAdminCustomerRoutes = router;

