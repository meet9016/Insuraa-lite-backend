/**
 * AI policy extraction (milestone 1), mounted at /api/v1/app/policy-extractions behind
 * tenantContext() (signed in, active membership, company not blocked).
 *
 *   GET  /config       limits (12 pages, max size), insurance types, AI credits left, availability
 *   POST /             one PDF (multipart `file`), with an Idempotency-Key header; the insurance type is
 *                      detected from the document
 *   GET  /             this user's readings (?view=all|active|review|failed|saved, paging) with counts
 *   GET  /:id          the job with its stored draft (creator only)
 *   PUT  /:id/draft    keeps the user's corrections on the draft (no new AI reading)
 *   POST /:id/retry    reads a failed PDF again from the kept file (a new job and credit)
 *   DELETE /:id        deletes a draft or a failed / cancelled reading
 *   GET  /:id/document the uploaded PDF, to show beside the policy form (creator only, until saved)
 *   POST /:id/cancel   cancel (the credit is refunded)
 *   POST /:id/save     zero-touch save: customer found or created from the PDF (PAN, mobile, email),
 *                      the policy, the family tree and the agent, in one request (autoSetup.service.ts)
 * All need the `policies.create` permission. Uploads: 20 per user per hour (plus AI credits).
 */
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import * as ExtractionController from './extraction.controller.js';
import { receivePdf } from './upload.middleware.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { autoSaveSchema } from './autoSetup.validation.js';
import { listExtractionsQuerySchema, reviewDraftSchema } from './extraction.validation.js';

const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.auth?.tid ?? 'none'}:${req.auth?.sub ?? 'none'}`,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many PDF uploads. Please try again in an hour.' },
});

const router = Router();
const canUpload = requirePermission('policies.create');

router.get('/config', canUpload, asyncHandler(ExtractionController.config));
router.post('/', canUpload, uploadLimiter, ExtractionController.precheck, receivePdf, asyncHandler(ExtractionController.submit));
router.get('/', canUpload, validate({ query: listExtractionsQuerySchema }), asyncHandler(ExtractionController.list));
router.get('/:id', canUpload, asyncHandler(ExtractionController.get));
router.put('/:id/draft', canUpload, validate({ body: reviewDraftSchema }), asyncHandler(ExtractionController.saveReview));
router.post('/:id/retry', canUpload, uploadLimiter, asyncHandler(ExtractionController.retry));
router.delete('/:id', canUpload, asyncHandler(ExtractionController.remove));
router.get('/:id/document', canUpload, asyncHandler(ExtractionController.document));
router.post('/:id/cancel', canUpload, asyncHandler(ExtractionController.cancel));
router.post('/:id/save', canUpload, validate({ body: autoSaveSchema }), asyncHandler(ExtractionController.save));

export const extractionRoutes = router;
