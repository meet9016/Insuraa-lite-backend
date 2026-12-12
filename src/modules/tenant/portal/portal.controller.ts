/**
 * HTTP handlers for the public customer portal (/api/v1/portal). Rules live in portal.service.ts.
 */
import { Request, Response } from 'express';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import * as PortalService from './portal.service.js';
import { documentEtag, sendStoredDocument } from '../../platform/storage/documentDelivery.js';

const bearer = (req: Request) => (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');

export const openSession = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Welcome', await PortalService.openSession(req.body.token, req.body.pin));
};

export const view = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Your policies', await PortalService.view(bearer(req)));
};

export const document = async (req: Request, res: Response): Promise<void> => {
  const { doc, content } = await PortalService.document(bearer(req), String(req.params.policyId), String(req.params.documentId));
  await sendStoredDocument(req, res, { content, fileName: doc.fileName, mimeType: 'application/pdf', sizeBytes: doc.sizeBytes, etag: documentEtag('policy', doc.documentId, doc.sha256, doc.sizeBytes) });
};
