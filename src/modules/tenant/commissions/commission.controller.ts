/**
 * HTTP handlers for commissions (/api/v1/app/commissions). Tenant and actor come from
 * tenantContext; rules and calculations live in CommissionService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import { indiaDay, sendCsv } from '../../../core/http/csv.js';
import { ApiError } from '../../../core/http/apiError.js';
import * as CommissionService from './commission.service.js';
import * as PaymentService from './commissionPayment.service.js';
import { CommissionExportQuery, CommissionFilters, EligibleQuery, ListCommissionsQuery, ListPaymentsQuery } from './commission.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await CommissionService.list(validatedQuery<ListCommissionsQuery>(req));
  ApiResponse.success(res, 'Commissions', { commissions: r.commissions, totals: r.totals }, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const summary = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission summary', await CommissionService.summary(validatedQuery<CommissionFilters>(req)));
};

export const byAgent = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission by agent', await CommissionService.byAgent(validatedQuery<CommissionFilters>(req)));
};

export const exportCsv = async (req: Request, res: Response): Promise<void> => {
  const q = validatedQuery<CommissionExportQuery>(req);
  const { rows, truncated } = await CommissionService.exportRows(q);
  sendCsv(res, `commissions-${q.report ?? 'policies'}-${indiaDay(new Date())}.csv`, rows, truncated);
};

export const forPolicy = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy commissions', await CommissionService.forPolicy(String(req.params.policyId)));
};

export const get = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission', await CommissionService.get(String(req.params.id)));
};

export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Commission added', await CommissionService.create(req.body, actor(req)));
};

export const update = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission updated', await CommissionService.update(String(req.params.id), req.body, actor(req)));
};

export const changeStatus = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission status changed', await CommissionService.changeStatus(String(req.params.id), req.body, actor(req)));
};

export const adjust = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Adjustment saved', await CommissionService.adjust(String(req.params.id), req.body, actor(req)));
};

export const hold = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, req.body.onHold ? 'Commission put on hold' : 'Commission released', await CommissionService.hold(String(req.params.id), req.body, actor(req)));
};

/* ---------- payments ---------- */

export const listPayments = async (req: Request, res: Response): Promise<void> => {
  const r = await PaymentService.list(validatedQuery<ListPaymentsQuery>(req));
  ApiResponse.success(res, 'Commission payments', r.payments, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const eligible = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commissions to settle', await PaymentService.eligible(validatedQuery<EligibleQuery>(req)));
};

export const getPayment = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Commission payment', await PaymentService.get(String(req.params.id)));
};

export const createPayment = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Payment recorded', await PaymentService.create(req.body, actor(req)));
};

export const allocate = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Payment allocated', await PaymentService.allocate(String(req.params.id), req.body, actor(req)));
};

export const reverseAllocation = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Allocation reversed', await PaymentService.reverseAllocation(String(req.params.id), String(req.params.allocationId), req.body.reason, actor(req)));
};

export const reversePayment = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Payment reversed', await PaymentService.reverse(String(req.params.id), req.body.reason, actor(req)));
};

export const attachPayment = async (req: Request, res: Response): Promise<void> => {
  if (!req.file) throw ApiError.badRequest('Choose a PDF file.', 'FILE_REQUIRED');
  ApiResponse.success(res, 'Attachment added', await PaymentService.attach(String(req.params.id), { path: req.file.path, originalname: req.file.originalname, size: req.file.size }, actor(req)));
};

export const paymentAttachment = async (req: Request, res: Response): Promise<void> => {
  const { stream, fileName } = await PaymentService.attachment(String(req.params.id));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/[^\w.\- ]+/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  stream.on('error', () => res.destroy());
  stream.pipe(res);
};
