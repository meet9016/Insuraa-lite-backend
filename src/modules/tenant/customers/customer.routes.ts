/**
 * Routes for tenant-scoped customers, mounted at /api/v1/app/customers behind tenantContext.
 * Each route checks a permission of the current membership (customers.read/create/update/delete).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as CustomerController from './customer.controller.js';
import { createCustomerSchema, updateCustomerSchema, listCustomersQuerySchema } from './customer.validation.js';

const router = Router();

router.get('/', requirePermission('customers.read'), validate({ query: listCustomersQuerySchema }), asyncHandler(CustomerController.list));
router.get('/:id', requirePermission('customers.read'), asyncHandler(CustomerController.getById));
router.post('/', requirePermission('customers.create'), validate({ body: createCustomerSchema }), asyncHandler(CustomerController.create));
router.patch('/:id', requirePermission('customers.update'), validate({ body: updateCustomerSchema }), asyncHandler(CustomerController.update));
router.delete('/:id', requirePermission('customers.delete'), asyncHandler(CustomerController.remove));

export const customerRoutes = router;
