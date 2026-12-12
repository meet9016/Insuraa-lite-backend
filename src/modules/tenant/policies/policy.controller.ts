/**
 * HTTP handlers for policies (/api/v1/app/policies). Tenant and actor come from tenantContext;
 * rules live in PolicyService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as PolicyService from './policy.service.js';
import { ListPoliciesQuery, PolicyFilters } from './policy.validation.js';
import { indiaDay, sendCsv } from '../../../core/http/csv.js';
import { documentEtag, sendStoredDocument } from '../../platform/storage/documentDelivery.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

/** The PDF (private, never cached by the browser; ETag / Range: documentDelivery.ts). */
export const document = async (req: Request, res: Response): Promise<void> => {
  const { doc, content } = await PolicyService.document(String(req.params.id), String(req.params.documentId));
  await sendStoredDocument(req, res, { content, fileName: doc.fileName, mimeType: 'application/pdf', sizeBytes: doc.sizeBytes, etag: documentEtag('policy', doc.documentId, doc.sha256, doc.sizeBytes) });
};

export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Policy created', await PolicyService.create(req.body, actor(req)));
};

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await PolicyService.list(validatedQuery<ListPoliciesQuery>(req));
  ApiResponse.success(res, 'Policies', r.policies, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const exportCsv = async (req: Request, res: Response): Promise<void> => {
  const { rows, truncated } = await PolicyService.exportRows(validatedQuery<PolicyFilters>(req));
  sendCsv(res, `policies-${indiaDay(new Date())}.csv`, rows, truncated);
};

export const assignAgent = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, req.body.agentId ? 'Agent assigned' : 'Agent removed', await PolicyService.assignAgent(String(req.params.id), req.body.agentId, actor(req)));
};

export const summary = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy summary', await PolicyService.summary());
};

export const get = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy', await PolicyService.getById(String(req.params.id)));
};

export const update = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy updated', await PolicyService.update(String(req.params.id), req.body, actor(req)));
};

export const changeStatus = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy status changed', await PolicyService.changeStatus(String(req.params.id), req.body.status, actor(req)));
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  await PolicyService.remove(String(req.params.id));
  ApiResponse.success(res, 'Policy deleted');
};
