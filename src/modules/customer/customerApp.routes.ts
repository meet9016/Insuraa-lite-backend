/**
 * The customer app API (/api/v1/customer). Separate from the staff API (/v1/app) and the PIN portal
 * (/v1/portal): only customer tokens are accepted here, and customer tokens are refused there.
 *   /auth/*   sign-in, invitations, sessions, passwords (customerAuth.routes.ts)
 *   /me       the account and its agencies
 *   everything else: agency data, behind customerContext() (link + agency checked on every request)
 *     GET /profile   the agency's record of this customer (read-only)
 *     GET /dashboard, /agency, /policies, /policies/:id, /policies/:id/documents/:documentId/content,
 *         /renewals, /claims, /claims/:id, /family, /family/members/:memberId   (read-only, Phase 3)
 */
import { Router } from 'express';
import { asyncHandler } from '../../core/http/asyncHandler.js';
import { authenticateCustomer, customerContext } from '../../core/middlewares/customerAuth.middleware.js';
import { receiveVaultFile } from '../tenant/vault/vault.storage.js';
import * as F from './customerFeatures.controller.js';
import * as V from './customerFeatures.validation.js';
import { customerAuthRoutes, customerMeRoutes } from '../customerAuth/customerAuth.routes.js';
import { validate } from '../../core/middlewares/validate.middleware.js';
import * as ProfileController from './profile.controller.js';
import * as CustomerDataController from './customerData.controller.js';
import { documentParams, documentQuery, idParams, listClaimsQuery, listPoliciesQuery, memberParams } from './customerData.validation.js';

const router = Router();
router.use('/auth', customerAuthRoutes);
router.use('/me', customerMeRoutes);
// Account-level (any agency): notification preferences and push device registration (Phase 6).
router.get('/me/notification-preferences', authenticateCustomer(), asyncHandler(F.getPreferences));
router.patch('/me/notification-preferences', authenticateCustomer(), validate({ body: V.preferencesSchema }), asyncHandler(F.updatePreferences));
router.post('/me/devices', authenticateCustomer(), validate({ body: V.deviceSchema }), asyncHandler(F.registerDevice));
router.delete('/me/devices', authenticateCustomer(), asyncHandler(F.unregisterDevice));

const agency = Router();
agency.use(customerContext());
agency.get('/profile', asyncHandler(ProfileController.get));
// Phase 3: read-only agency data, always limited to the linked customer (customerData.service.ts).
agency.get('/dashboard', asyncHandler(CustomerDataController.dashboard));
agency.get('/agency', asyncHandler(CustomerDataController.agency));
agency.get('/policies', validate({ query: listPoliciesQuery }), asyncHandler(CustomerDataController.listPolicies));
agency.get('/policies/:id', validate({ params: idParams }), asyncHandler(CustomerDataController.getPolicy));
agency.get('/policies/:id/documents/:documentId/content', validate({ params: documentParams, query: documentQuery }), asyncHandler(CustomerDataController.policyDocument));
agency.get('/renewals', asyncHandler(CustomerDataController.renewals));
agency.get('/claims', validate({ query: listClaimsQuery }), asyncHandler(CustomerDataController.listClaims));
agency.get('/claims/:id', validate({ params: idParams }), asyncHandler(CustomerDataController.getClaim));
agency.get('/family', asyncHandler(CustomerDataController.family));
agency.get('/family/members/:memberId', validate({ params: memberParams }), asyncHandler(CustomerDataController.familyMember));
// Phase 4: document vault (owner only), sharing, agent document requests.
agency.get('/vault', asyncHandler(F.vaultSummary));
agency.get('/documents', validate({ query: V.listDocumentsQuery }), asyncHandler(F.listDocuments));
agency.post('/documents', receiveVaultFile, asyncHandler(F.uploadDocument));
agency.get('/documents/:id', validate({ params: V.idParams }), asyncHandler(F.getDocument));
agency.patch('/documents/:id', validate({ params: V.idParams, body: V.updateDocumentSchema }), asyncHandler(F.updateDocument));
agency.delete('/documents/:id', validate({ params: V.idParams }), asyncHandler(F.deleteDocument));
agency.get('/documents/:id/content', validate({ params: V.idParams, query: V.contentQuery }), asyncHandler(F.documentContent));
agency.post('/documents/:id/versions', validate({ params: V.idParams }), receiveVaultFile, asyncHandler(F.addVersion));
agency.get('/documents/:id/activity', validate({ params: V.idParams }), asyncHandler(F.documentActivity));
agency.post('/documents/:id/grants', validate({ params: V.idParams, body: V.shareSchema }), asyncHandler(F.share));
agency.get('/activity', asyncHandler(F.allActivity));
agency.get('/share-targets', asyncHandler(F.shareTargets));
agency.get('/grants', asyncHandler(F.myGrants));
agency.post('/grants/:grantId/revoke', validate({ params: V.grantParams }), asyncHandler(F.revokeGrant));
agency.get('/document-requests', validate({ query: V.documentRequestsQuery }), asyncHandler(F.documentRequests));
agency.get('/document-requests/:id', validate({ params: V.idParams }), asyncHandler(F.documentRequest));
agency.post('/document-requests/:id/approve', validate({ params: V.idParams, body: V.approveDocumentRequestSchema }), asyncHandler(F.approveDocumentRequest));
agency.post('/document-requests/:id/reject', validate({ params: V.idParams, body: V.rejectSchema }), asyncHandler(F.rejectDocumentRequest));
// Phase 5: requests to the agency (profile / family changes, applied only on staff approval).
agency.get('/requests', asyncHandler(F.requests));
agency.post('/requests', validate({ body: V.customerRequestSchema }), asyncHandler(F.createRequest));
agency.get('/requests/:id', validate({ params: V.idParams }), asyncHandler(F.request));
agency.post('/requests/:id/cancel', validate({ params: V.idParams }), asyncHandler(F.cancelRequest));
// Phase 6: notifications.
agency.get('/notifications', validate({ query: V.notificationsQuery }), asyncHandler(F.notifications));
agency.get('/notifications/unread-count', asyncHandler(F.unreadCount));
agency.post('/notifications/read-all', asyncHandler(F.markAllRead));
agency.post('/notifications/:id/read', validate({ params: V.idParams }), asyncHandler(F.markRead));
// Phase 7: claim assistance (separate from the insurer's claims, which stay read-only).
agency.get('/claim-assistance', asyncHandler(F.assistanceList));
agency.post('/claim-assistance', validate({ body: V.createAssistanceSchema }), asyncHandler(F.createAssistance));
agency.get('/claim-assistance/:id', validate({ params: V.idParams }), asyncHandler(F.assistance));
agency.post('/claim-assistance/:id/messages', validate({ params: V.idParams, body: V.replySchema }), asyncHandler(F.replyAssistance));
agency.post('/claim-assistance/:id/cancel', validate({ params: V.idParams }), asyncHandler(F.cancelAssistance));
router.use(agency);

export const customerAppRoutes = router;
