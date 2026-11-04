/**
 * HTTP handlers for follow-ups (/api/v1/app/follow-ups). Tenant and actor come from
 * tenantContext; rules live in FollowUpService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as FollowUpService from './followUp.service.js';
import { ListFollowUpsQuery } from './followUp.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);
const id = (req: Request) => String(req.params.id);

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await FollowUpService.list(validatedQuery<ListFollowUpsQuery>(req));
  ApiResponse.success(res, 'Follow-ups', { followUps: r.followUps, counts: r.counts }, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const calendar = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up calendar', await FollowUpService.calendar(validatedQuery<{ month: string }>(req).month));
};

export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Follow-up scheduled', await FollowUpService.create(req.body, actor(req)));
};

export const updateNotes = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up saved', await FollowUpService.updateNotes(id(req), req.body, actor(req)));
};

export const complete = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up completed', await FollowUpService.complete(id(req), req.body, actor(req)));
};

export const cancel = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up cancelled', await FollowUpService.cancel(id(req), req.body, actor(req)));
};

export const reschedule = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up rescheduled', await FollowUpService.reschedule(id(req), req.body, actor(req)));
};
