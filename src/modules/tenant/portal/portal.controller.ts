/**
 * HTTP handlers for the public customer portal (/api/v1/portal). Rules live in portal.service.ts.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import * as PortalService from './portal.service.js';

const bearer = (req: Request) => (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');

export const openSession = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Welcome', await PortalService.openSession(req.body.token, req.body.pin));
};

export const view = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Your policies', await PortalService.view(bearer(req)));
};

export const document = async (req: Request, res: Response): Promise<void> => {
  const { doc, stream } = await PortalService.document(bearer(req), String(req.params.policyId), String(req.params.documentId));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${doc.fileName.replace(/[^\w.\- ]+/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  stream.on('error', () => res.destroy());
  stream.pipe(res);
};
