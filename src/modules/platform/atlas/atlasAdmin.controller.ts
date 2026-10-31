/**
 * HTTP handlers for the Super Admin infrastructure endpoints (/api/v1/platform/provisioning and
 * /api/v1/platform/atlas). Rules live in AtlasAdminService and ProvisioningService.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { AtlasAdminService, publicJob } from './atlasAdmin.service.js';
import { ProvisioningService } from './provisioning.service.js';
import { IProvisioningJob } from './provisioningJob.model.js';

const actor = (req: Request) => ({ kind: 'user' as const, id: req.auth!.sub });

export class AtlasAdminController {
  static listJobs = async (req: Request, res: Response): Promise<void> => {
    const r = await AtlasAdminService.listJobs(req.query as never);
    ApiResponse.success(res, 'Provisioning jobs', r.jobs, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages, counts: r.counts });
  };

  static retry = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Job queued again', publicJob((await ProvisioningService.retry(String(req.params.id), actor(req))) as IProvisioningJob));
  };

  static review = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Job marked for review', publicJob((await ProvisioningService.markForReview(String(req.params.id), actor(req))) as IProvisioningJob));
  };

  static cleanup = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Job resources removed', publicJob((await ProvisioningService.cleanup(String(req.params.id), actor(req))) as IProvisioningJob));
  };

  static listOrganizations = async (_req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Atlas organizations', await AtlasAdminService.listOrganizations());
  };

  static registerOrganization = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.created(res, 'Organization registered', await AtlasAdminService.registerOrganization(req.body, req.auth!.sub));
  };

  static updateOrganization = async (req: Request, res: Response): Promise<void> => {
    ApiResponse.success(res, 'Organization updated', await AtlasAdminService.updateOrganization(String(req.params.id), req.body, req.auth!.sub));
  };
}
