/**
 * Routes for super admin client management, mounted at /api/v1/platform/tenants.
 *
 * Only URL → middleware → controller mapping. The platform guard (requirePlatform)
 * is applied once where the /platform router is mounted (routes/index.ts).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as TenantController from './tenant.controller.js';
import {
  listTenantsQuery,
  createTenantSchema,
  updateTenantStatusSchema,
  extendTrialSchema,
  assignPlanSchema,
  membershipStatusSchema,
  confirmDeletionSchema,
  tenantAuditQuery,
} from './tenant.validation.js';

const router = Router();

router.get('/', validate({ query: listTenantsQuery }), asyncHandler(TenantController.list));
router.post('/', validate({ body: createTenantSchema }), asyncHandler(TenantController.create));
router.get('/:id', asyncHandler(TenantController.detail));
router.patch('/:id/status', validate({ body: updateTenantStatusSchema }), asyncHandler(TenantController.updateStatus));
router.post('/:id/extend-trial', validate({ body: extendTrialSchema }), asyncHandler(TenantController.extendTrial));
router.post('/:id/assign-plan', validate({ body: assignPlanSchema }), asyncHandler(TenantController.assignPlan));
// Permanent deletion of a cleanup-eligible client (typed confirmation), and retry after an error.
router.post('/:id/deletion', validate({ body: confirmDeletionSchema }), asyncHandler(TenantController.requestDeletion));
router.post('/:id/deletion/retry', asyncHandler(TenantController.retryDeletion));
// The client's audit trail (deletion steps, failures, retries, state changes). Read-only.
router.get('/:id/audit', validate({ query: tenantAuditQuery }), asyncHandler(TenantController.audit));
router.get('/:id/infrastructure', asyncHandler(TenantController.infrastructure));
router.post('/:id/provision', asyncHandler(TenantController.provision));
router.get('/:id/members', asyncHandler(TenantController.members));
router.patch('/:id/members/:membershipId/status', validate({ body: membershipStatusSchema }), asyncHandler(TenantController.setMembershipStatus));
router.get('/:id/invitations', asyncHandler(TenantController.invitations));
router.post('/:id/invitations/:invitationId/resend', asyncHandler(TenantController.resendInvitation));
router.delete('/:id/invitations/:invitationId', asyncHandler(TenantController.revokeInvitation));

export const tenantRoutes = router;
