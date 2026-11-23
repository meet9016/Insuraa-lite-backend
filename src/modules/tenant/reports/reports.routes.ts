/**
 * Reports hub, mounted at /api/v1/app/reports behind tenantContext.
 *
 *   GET /                 the reports this member may open, with their counts
 *   GET /:key             one report: KPIs, charts, a page of rows (?page, ?limit, ?search)
 *   GET /:key/export      the whole report as CSV for Excel (?search)
 * Each report needs its own permission (reports.service.ts); agents see only their own business and
 * never the team or AI ledger reports.
 */
import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { sendCsv } from '../../../core/http/csv.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as ReportsService from './reports.service.js';

const key = z.object({ key: z.string().regex(/^[a-z-]{3,40}$/) });
const viewQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  search: z.string().trim().max(100).optional(),
});
const exportQuery = z.object({ search: z.string().trim().max(100).optional() });

const router = Router();

router.get(
  '/',
  asyncHandler(async (_req: Request, res: Response) => ApiResponse.success(res, 'Reports', await ReportsService.hub()))
);
router.get(
  '/:key',
  validate({ params: key, query: viewQuery }),
  asyncHandler(async (req: Request, res: Response) => ApiResponse.success(res, 'Report', await ReportsService.view(String(req.params.key), validatedQuery<z.infer<typeof viewQuery>>(req))))
);
router.get(
  '/:key/export',
  requirePermission('reports.export'),
  validate({ params: key, query: exportQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await ReportsService.exportRows(String(req.params.key), validatedQuery<z.infer<typeof exportQuery>>(req).search);
    sendCsv(res, out.fileName, out.rows, out.truncated);
  })
);

export const reportRoutes = router;
