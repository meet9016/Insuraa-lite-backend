/**
 * HTTP handlers for the CRM: /api/v1/platform/crm (super admins and staff; CrmService limits staff
 * to their assigned clients) and the super admin sales overview (/api/v1/platform/sales-overview).
 * The acting user always comes from the verified token (req.user), never from the request.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as CrmService from './crm.service.js';
import { CrmActor } from './crm.service.js';
import { ClientListFilters, FollowUpCountsQuery, FollowUpsQuery, NotesQuery, OverviewQuery } from './crm.validation.js';

const actor = (req: Request): CrmActor => ({ id: req.user!._id, name: req.user!.name, isSuperAdmin: req.user!.isSuperAdmin === true });

export const dashboard = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'CRM dashboard', await CrmService.dashboard(actor(req)));
};

export const listClients = async (req: Request, res: Response): Promise<void> => {
  const r = await CrmService.listClients(actor(req), validatedQuery<ClientListFilters>(req));
  ApiResponse.success(res, 'Clients', r.clients, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const getClient = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Client', await CrmService.getClient(actor(req), String(req.params.id)));
};

export const listNotes = async (req: Request, res: Response): Promise<void> => {
  const r = await CrmService.listNotes(actor(req), String(req.params.id), validatedQuery<NotesQuery>(req));
  ApiResponse.success(res, 'Notes', r.notes, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const createNote = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Note added', await CrmService.createNote(actor(req), String(req.params.id), req.body));
};

export const listFollowUps = async (req: Request, res: Response): Promise<void> => {
  const r = await CrmService.listFollowUps(actor(req), validatedQuery<FollowUpsQuery>(req));
  ApiResponse.success(res, 'Follow-ups', r.items, { page: r.page, limit: r.limit, hasMore: r.hasMore, ...(r.counts ? { counts: r.counts } : {}) });
};

export const followUpCounts = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up counts', await CrmService.followUpCounts(actor(req), validatedQuery<FollowUpCountsQuery>(req)));
};

export const completeFollowUp = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up completed', await CrmService.completeFollowUp(actor(req), String(req.params.id), req.body));
};

export const cancelFollowUp = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up cancelled', await CrmService.cancelFollowUp(actor(req), String(req.params.id), req.body.reason));
};

export const rescheduleFollowUp = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Follow-up rescheduled', await CrmService.rescheduleFollowUp(actor(req), String(req.params.id), req.body));
};

/** Super admin only (mounted in superAdmin.routes.ts behind requirePlatform). */
export const salesOverview = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Sales overview', await CrmService.salesOverview(validatedQuery<OverviewQuery>(req).days));
};
