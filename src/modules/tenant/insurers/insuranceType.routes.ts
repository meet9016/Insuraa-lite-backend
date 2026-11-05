/**
 * The Insurance Type Master for the client app (/api/v1/app/insurance-types, policies.read):
 * active types with their sub-types, form type and sub-type field. Read-only (a Super Admin edits it).
 */
import { Request, Response, Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import { listTypes } from '../../platform/masters/masters.match.js';

const list = async (_req: Request, res: Response) => {
  const types = await listTypes(true);
  ApiResponse.success(
    res,
    'Insurance types',
    types.map((t) => ({ code: t.code, name: t.name, description: t.description, formType: t.formType, category: t.category, subTypeField: t.subTypeField, aliases: t.aliases, subTypes: t.subTypes.filter((s) => s.active).map((s) => ({ code: s.code, name: s.name })) }))
  );
};

const router = Router();
router.get('/', requirePermission('policies.read'), asyncHandler(list));
export const insuranceTypeRoutes = router;
