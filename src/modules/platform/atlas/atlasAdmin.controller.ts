/**
 * HTTP handlers for the Super Admin infrastructure endpoints (/api/v1/platform/provisioning and
 * /api/v1/platform/atlas). Rules live in AtlasAdminService and ProvisioningService.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as AtlasAdminService from './atlasAdmin.service.js';
import { publicJob } from './atlasAdmin.service.js';
import * as ProvisioningService from './provisioning.service.js';
import { IProvisioningJob } from './provisioningJob.model.js';
import { ListJobsQuery } from './atlasAdmin.validation.js';

const actor = (req: Request) => ({ kind: 'user' as const, id: req.auth!.sub });

export const listJobs = async (req: Request, res: Response): Promise<void> => {
  const r = await AtlasAdminService.listJobs(validatedQuery<ListJobsQuery>(req));
  ApiResponse.success(res, 'Provisioning jobs', r.jobs, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages, counts: r.counts });
};

export const retry = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Job queued again', publicJob((await ProvisioningService.retry(String(req.params.id), actor(req))) as IProvisioningJob));
};

export const review = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Job marked for review', publicJob((await ProvisioningService.markForReview(String(req.params.id), actor(req))) as IProvisioningJob));
};

export const cleanup = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Job resources removed', publicJob((await ProvisioningService.cleanup(String(req.params.id), actor(req))) as IProvisioningJob));
};

export const listOrganizations = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Atlas organizations', await AtlasAdminService.listOrganizations());
};

export const registerOrganization = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Organization registered', await AtlasAdminService.registerOrganization(req.body, req.auth!.sub));
};

export const updateOrganization = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Organization updated', await AtlasAdminService.updateOrganization(String(req.params.id), req.body, req.auth!.sub));
};
