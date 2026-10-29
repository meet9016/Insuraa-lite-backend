import { Router } from 'express';
import { CustomerController } from '../controllers/customer/customer.controller.js';
import { validate } from '../middlewares/validate.middleware.js';
import { authenticate } from '../middlewares/auth.middleware.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { createCustomerSchema, updateCustomerSchema } from '../validations/customer.validation.js';

const router = Router();

router.use(authenticate);

router.post(
  '/',
  validate({ body: createCustomerSchema }),
  asyncHandler(CustomerController.createCustomer)
);

router.get('/', asyncHandler(CustomerController.getCustomers));
router.get('/:id', asyncHandler(CustomerController.getCustomerById));

router.patch(
  '/:id',
  validate({ body: updateCustomerSchema }),
  asyncHandler(CustomerController.updateCustomer)
);

router.delete('/:id', asyncHandler(CustomerController.deleteCustomer));

export const customerRoutes = router;

