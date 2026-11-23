/**
 * Routes for the current tenant's team, mounted at /api/v1/app/team behind tenantContext.
 * Each route needs a permission of the CURRENT membership (memberships/permissions.ts):
 * team.read to view, team.invite to invite/resend/revoke, team.manage to change roles,
 * permissions or remove members. People join only by accepting an invitation.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as TeamController from './team.controller.js';
import { inviteMemberSchema, changeRoleSchema, updatePermissionsSchema } from './team.validation.js';

const router = Router();

router.get('/', requirePermission('team.read'), asyncHandler(TeamController.list));
router.get('/permission-catalog', requirePermission('team.read'), asyncHandler(TeamController.permissionCatalog));
router.get('/invitations', requirePermission('team.read'), asyncHandler(TeamController.listInvitations));
router.post('/invitations', requirePermission('team.invite'), validate({ body: inviteMemberSchema }), asyncHandler(TeamController.invite));
router.post('/invitations/:invitationId/resend', requirePermission('team.invite'), asyncHandler(TeamController.resendInvitation));
router.delete('/invitations/:invitationId', requirePermission('team.invite'), asyncHandler(TeamController.revokeInvitation));
router.patch('/:membershipId/role', requirePermission('team.manage'), validate({ body: changeRoleSchema }), asyncHandler(TeamController.changeRole));
router.patch('/:membershipId/permissions', requirePermission('team.manage'), validate({ body: updatePermissionsSchema }), asyncHandler(TeamController.updatePermissions));
router.delete('/:membershipId', requirePermission('team.manage'), asyncHandler(TeamController.remove));

export const teamRoutes = router;
