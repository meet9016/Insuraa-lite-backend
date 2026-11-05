/**
 * Routes for tenant-scoped customers, mounted at /api/v1/app/customers behind tenantContext.
 * Each route checks a permission of the current membership (customers.read/create/update/delete);
 * the services also limit agents to their own customers (customerAccess.ts).
 *
 *   GET  /book/summary, GET /book            Customer Book dashboard and directory       customers.read
 *   GET  /duplicates                          probable duplicate pairs                    customers.read
 *   POST /check-duplicates                    possible duplicates of details being typed  customers.read
 *   GET  /portal-links                        every portal link the member may see       customers.read
 *   POST /portal-links/:linkId/revoke                                                     customers.update
 *   GET  /:id/profile, GET /:id/duplicates                                                customers.read
 *   POST /:id/merge { intoId }                merge this customer into another           customers.delete
 *   GET/POST /:id/portal-links                list / create (regenerate) a portal link   customers.read / update
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as CustomerController from './customer.controller.js';
import { bookQuerySchema, checkDuplicatesSchema, createCustomerSchema, listCustomersQuerySchema, mergeCustomerSchema, updateCustomerSchema } from './customer.validation.js';
import { portalLinkSchema } from '../portal/portal.validation.js';

const router = Router();

router.get('/', requirePermission('customers.read'), validate({ query: listCustomersQuerySchema }), asyncHandler(CustomerController.list));
router.get('/book/summary', requirePermission('customers.read'), asyncHandler(CustomerController.bookSummary));
router.get('/book', requirePermission('customers.read'), validate({ query: bookQuerySchema }), asyncHandler(CustomerController.book));
router.get('/duplicates', requirePermission('customers.read'), asyncHandler(CustomerController.allDuplicates));
router.post('/check-duplicates', requirePermission('customers.read'), validate({ body: checkDuplicatesSchema }), asyncHandler(CustomerController.checkDuplicates));
router.get('/portal-links', requirePermission('customers.read'), asyncHandler(CustomerController.portalLinks));
router.post('/portal-links/:linkId/revoke', requirePermission('customers.update'), asyncHandler(CustomerController.revokePortalLink));
router.get('/:id', requirePermission('customers.read'), asyncHandler(CustomerController.getById));
router.get('/:id/profile', requirePermission('customers.read'), asyncHandler(CustomerController.profile));
router.get('/:id/duplicates', requirePermission('customers.read'), asyncHandler(CustomerController.duplicates));
router.post('/:id/merge', requirePermission('customers.delete'), validate({ body: mergeCustomerSchema }), asyncHandler(CustomerController.merge));
router.get('/:id/portal-links', requirePermission('customers.read'), asyncHandler(CustomerController.portalLinks));
router.post('/:id/portal-links', requirePermission('customers.update'), validate({ body: portalLinkSchema }), asyncHandler(CustomerController.createPortalLink));
router.post('/', requirePermission('customers.create'), validate({ body: createCustomerSchema }), asyncHandler(CustomerController.create));
router.patch('/:id', requirePermission('customers.update'), validate({ body: updateCustomerSchema }), asyncHandler(CustomerController.update));
router.delete('/:id', requirePermission('customers.delete'), asyncHandler(CustomerController.remove));

export const customerRoutes = router;
