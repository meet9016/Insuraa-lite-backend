/**
 * Public customer portal (/api/v1/portal, no login): the customer opens their private link and
 * enters the PIN. Rate-limited per IP; every request re-checks the link (portal.service.ts).
 *   POST /session { token, pin }                    -> { sessionToken, customerName }
 *   GET  /me                    (Bearer session)    -> their company, contact and policies
 *   GET  /policies/:policyId/documents/:documentId  (Bearer session) -> the PDF
 */
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as PortalController from './portal.controller.js';
import { portalSessionSchema } from './portal.validation.js';

const limiter = rateLimit({ windowMs: 15 * 60_000, max: 60, standardHeaders: true, legacyHeaders: false, message: { success: false, code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } });

const router = Router();
router.use(limiter);
router.post('/session', validate({ body: portalSessionSchema }), asyncHandler(PortalController.openSession));
router.get('/me', asyncHandler(PortalController.view));
router.get('/policies/:policyId/documents/:documentId', asyncHandler(PortalController.document));

export const portalRoutes = router;
