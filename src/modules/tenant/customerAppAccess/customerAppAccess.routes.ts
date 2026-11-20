/**
 * Customer app access, managed by staff (/api/v1/app/customers, tenantContext from routes/index.ts):
 *   GET  /:id/app-access                                   customers.read      link + invitations
 *   POST /:id/app-invitations { channel, language }        customers.appInvite email invitation
 *   POST /:id/app-invitations/:invitationId/revoke         customers.appInvite
 *   POST /:id/app-access/revoke { reason? }                customers.appInvite unlink from this agency
 * Agents: only customers they can see (the service checks customerAccess).
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as CustomerAppAccessController from './customerAppAccess.controller.js';
import { customerParams, invitationParams, inviteSchema, revokeAccessSchema } from './customerAppAccess.validation.js';

const router = Router();
router.get('/:id/app-access', requirePermission('customers.read'), validate({ params: customerParams }), asyncHandler(CustomerAppAccessController.status));
router.post('/:id/app-invitations', requirePermission('customers.appInvite'), validate({ params: customerParams, body: inviteSchema }), asyncHandler(CustomerAppAccessController.invite));
router.post('/:id/app-invitations/:invitationId/revoke', requirePermission('customers.appInvite'), validate({ params: invitationParams }), asyncHandler(CustomerAppAccessController.revokeInvitation));
router.post('/:id/app-access/revoke', requirePermission('customers.appInvite'), validate({ params: customerParams, body: revokeAccessSchema }), asyncHandler(CustomerAppAccessController.revokeAccess));

export const customerAppAccessRoutes = router;
