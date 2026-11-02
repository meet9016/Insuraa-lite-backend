/**
 * HTTP handlers for policies (/api/v1/app/policies). Tenant and actor come from tenantContext;
 * rules live in PolicyService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { PolicyService } from './policy.service.js';
import { ListPoliciesQuery } from './policy.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

export class PolicyController {
  static document = async (req: Request, res: Response): Promise<void> => {
    const { doc, stream } = await PolicyService.document(String(req.params.id), String(req.params.documentId));
    const name = doc.fileName.replace(/[^\w.\- ]+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${name}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  };

  static create = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.created(res, 'Policy created', await PolicyService.create(req.body, actor(req)));
  };

  static list = async (req: Request, res: Response): Promise<void> => {
    const r = await PolicyService.list(req.query as unknown as ListPoliciesQuery);
    ApiResponse.success(res, 'Policies', r.policies, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
  };

  static summary = async (_req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Policy summary', await PolicyService.summary());
  };

  static get = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Policy', await PolicyService.getById(String(req.params.id)));
  };

  static update = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Policy updated', await PolicyService.update(String(req.params.id), req.body, actor(req)));
  };

  static changeStatus = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Policy status changed', await PolicyService.changeStatus(String(req.params.id), req.body.status, actor(req)));
  };

  static remove = async (req: Request, res: Response): Promise<void> => {
    await PolicyService.remove(String(req.params.id));
    ApiResponse.success(res, 'Policy deleted');
  };
}
