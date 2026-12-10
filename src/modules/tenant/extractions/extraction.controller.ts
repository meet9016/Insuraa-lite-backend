/**
 * HTTP layer for policy extraction (/api/v1/app/policy-extractions). The company and user always
 * come from the token (tenantContext), never from the request. Every job lookup is limited to the
 * job's creator in that company.
 */
import fsp from 'node:fs/promises';
import { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { ApiError } from '../../../core/http/apiError.js';
import * as ExtractionService from '../../platform/extractions/extraction.service.js';
import { toPublicJob } from '../../platform/extractions/extraction.service.js';
import { buildPolicyPrefill } from './prefill.js';
import { AutoSaveBody, saveFromExtraction } from './autoSetup.service.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import { ListExtractionsQuery } from './extraction.validation.js';

const IDEMPOTENCY = /^[A-Za-z0-9_-]{8,100}$/;

const ids = (req: Request) => ({ tenantId: req.tenant!._id as Types.ObjectId, userId: new Types.ObjectId(req.auth!.sub) });

/** Before the upload: extraction available, a credit left, a valid Idempotency-Key. */
export const precheck = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
  try {
    ExtractionService.assertAvailable();
    if (!IDEMPOTENCY.test(req.get('idempotency-key') ?? '')) throw ApiError.badRequest('Missing or invalid Idempotency-Key header.', 'IDEMPOTENCY_KEY_REQUIRED');
    await ExtractionService.assertHasCredit(ids(req).tenantId, req.membership!);
    next();
  } catch (error) {
    next(error);
  }
};

export const config = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Extraction settings', await ExtractionService.config(ids(req).tenantId, req.membership!));
};

export const submit = async (req: Request, res: Response): Promise<void> => {
  const file = req.file;
  try {
    if (!file) throw ApiError.badRequest('Choose a PDF file to upload.', 'FILE_REQUIRED');
    const { tenantId, userId } = ids(req);
    const { job, created } = await ExtractionService.submit({
      tenantId,
      userId,
      membership: req.membership!,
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

export const list = async (req: Request, res: Response): Promise<void> => {
  const { tenantId, userId } = ids(req);
  const r = await ExtractionService.list(tenantId, userId, validatedQuery<ListExtractionsQuery>(req));
  ApiResponse.success(res, 'Policy readings', { jobs: r.jobs, counts: r.counts }, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const get = async (req: Request, res: Response): Promise<void> => {
  const { tenantId, userId } = ids(req);
  const job = await ExtractionService.get(String(req.params.id), tenantId, userId);
  const pub = toPublicJob(job);
  // The policy form, prefilled from the result (until a policy is saved from it).
  const form = pub.result && !job.savedPolicyId ? await buildPolicyPrefill(job) : null;
  ApiResponse.success(res, 'Extraction', { ...pub, form });
};

/** The user's corrections on the draft. Never runs the AI again. */
export const saveReview = async (req: Request, res: Response): Promise<void> => {
  const { tenantId, userId } = ids(req);
  ApiResponse.success(res, 'Draft saved', toPublicJob(await ExtractionService.saveReview(String(req.params.id), tenantId, userId, req.body.values)));
};

export const retry = async (req: Request, res: Response): Promise<void> => {
  const { tenantId, userId } = ids(req);
  ApiResponse.created(res, 'Reading it again.', toPublicJob(await ExtractionService.retry(String(req.params.id), tenantId, userId, req.membership!)));
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  const { tenantId, userId } = ids(req);
  await ExtractionService.removeJob(String(req.params.id), tenantId, userId);
  ApiResponse.success(res, 'Removed');
};

/** The uploaded PDF, shown beside the policy form while it is reviewed (creator only, until saved). */
export const document = async (req: Request, res: Response): Promise<void> => {
  const { tenantId, userId } = ids(req);
  const doc = await ExtractionService.documentForReview(String(req.params.id), tenantId, userId);
  if (!doc) throw new ApiError(404, 'The uploaded PDF is no longer available here.', undefined, 'DOCUMENT_UNAVAILABLE');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${doc.fileName.replace(/[^\w.\- ]+/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  doc.stream.on('error', () => res.destroy());
  doc.stream.pipe(res);
};

export const cancel = async (req: Request, res: Response): Promise<void> => {
  const { tenantId, userId } = ids(req);
  ApiResponse.success(res, 'Cancellation requested', toPublicJob(await ExtractionService.cancel(String(req.params.id), tenantId, userId)));
};

/** Zero-touch save: the customer, the policy, the family tree and the agent from this reading. */
export const save = async (req: Request, res: Response): Promise<void> => {
  const { userId } = ids(req);
  const result = await saveFromExtraction(String(req.params.id), req.body as AutoSaveBody, userId);
  if (result.alreadySaved) ApiResponse.success(res, 'A policy was already saved from this PDF.', result);
  else ApiResponse.created(res, 'Policy saved', result);
};
