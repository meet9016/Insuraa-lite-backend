/**
 * HTTP layer for policy extraction (/api/v1/app/policy-extractions). The company and user always
 * come from the token (tenantContext), never from the request. Every job lookup is limited to the
 * job's creator in that company.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { ApiError } from '../../../core/http/apiError.js';
import { ExtractionService, toPublicJob } from '../../platform/extractions/extraction.service.js';
import { buildPolicyPrefill } from './prefill.js';

const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,100}$/;

const ids = (req: Request) => ({ tenantId: req.tenant!._id as Types.ObjectId, userId: new Types.ObjectId(req.auth!.sub) });

export class ExtractionController {
  /** Before the upload: extraction available, a credit left, a valid Idempotency-Key. */
  static precheck = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      ExtractionService.assertAvailable();
      if (!IDEMPOTENCY.test(req.get('idempotency-key') ?? '')) throw ApiError.badRequest('Missing or invalid Idempotency-Key header.', 'IDEMPOTENCY_KEY_REQUIRED');
      await ExtractionService.assertHasCredit(ids(req).tenantId);
      next();
    } catch (error) {
      next(error);
    }
  };

  static config = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Extraction settings', await ExtractionService.config(ids(req).tenantId));
  };

  static submit = async (req: Request, res: Response): Promise<void> => {
    const file = req.file;
    try {
      if (!file) throw ApiError.badRequest('Choose a PDF file to upload.', 'FILE_REQUIRED');
      const { tenantId, userId } = ids(req);
      const { job, created } = await ExtractionService.submit({
        tenantId,
        userId,
        idempotencyKey: req.get('idempotency-key')!,
        upload: { path: file.path, originalname: file.originalname, size: file.size },
      });
      if (created) ApiResponse.created(res, 'PDF received. Reading it now.', toPublicJob(job));
      else ApiResponse.success(res, 'This upload was already received.', toPublicJob(job));
    } catch (error) {
      if (file) await fsp.rm(file.path, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  static get = async (req: Request, res: Response): Promise<void> => {
    const { tenantId, userId } = ids(req);
    const job = await ExtractionService.get(String(req.params.id), tenantId, userId);
    const pub = toPublicJob(job);
    // The policy form, prefilled from the result (until a policy is saved from it).
    const form = pub.result && !job.savedPolicyId ? await buildPolicyPrefill(job) : null;
    ApiResponse.success(res, 'Extraction', { ...pub, form });
  };

  /** The uploaded PDF, shown beside the policy form while it is reviewed (creator only, until saved or expired). */
  static document = async (req: Request, res: Response): Promise<void> => {
    const { tenantId, userId } = ids(req);
    const doc = await ExtractionService.documentForReview(String(req.params.id), tenantId, userId);
    if (!doc) throw new ApiError(404, 'The uploaded PDF is no longer available here.', undefined, 'DOCUMENT_UNAVAILABLE');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${doc.fileName.replace(/[^\w.\- ]+/g, '_')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const stream = fs.createReadStream(doc.path);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  };

  static cancel = async (req: Request, res: Response): Promise<void> => {
    const { tenantId, userId } = ids(req);
    ApiResponse.success(res, 'Cancellation requested', toPublicJob(await ExtractionService.cancel(String(req.params.id), tenantId, userId)));
  };
}
