/** HTTP handlers for the customer app's read-only agency data (/api/v1/customer/...). */
import { Request, Response } from 'express';
import { ApiResponse } from '../../core/http/apiResponse.js';
import { validatedQuery } from '../../core/http/validatedRequest.js';
import * as CustomerDataService from './customerData.service.js';
import { documentEtag, sendStoredDocument } from '../platform/storage/documentDelivery.js';
import { DocumentQuery, ListClaimsQuery, ListPoliciesQuery } from './customerData.validation.js';

export const dashboard = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Dashboard', await CustomerDataService.dashboard());
};

export const listPolicies = async (req: Request, res: Response): Promise<void> => {
  const r = await CustomerDataService.listPolicies(validatedQuery<ListPoliciesQuery>(req));
  ApiResponse.success(res, 'Policies', r.policies, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const getPolicy = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy', await CustomerDataService.getPolicy(String(req.params.id)));
};

/** Streams a policy PDF; never cached, never sniffed, sandboxed if opened in a browser (documentDelivery.ts). */
export const policyDocument = async (req: Request, res: Response): Promise<void> => {
  const { disposition } = validatedQuery<DocumentQuery>(req);
  const { doc, content } = await CustomerDataService.openPolicyDocument(String(req.params.id), String(req.params.documentId));
  await sendStoredDocument(req, res, { content, fileName: doc.fileName, mimeType: 'application/pdf', sizeBytes: doc.sizeBytes, etag: documentEtag('policy', doc.documentId, doc.sha256, doc.sizeBytes) }, { disposition });
};

export const renewals = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Renewals', await CustomerDataService.renewals());
};

export const listClaims = async (req: Request, res: Response): Promise<void> => {
  const r = await CustomerDataService.listClaims(validatedQuery<ListClaimsQuery>(req));
  ApiResponse.success(res, 'Claims', r.claims, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const getClaim = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Claim', await CustomerDataService.getClaim(String(req.params.id)));
};

export const family = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Family', await CustomerDataService.family());
};

export const familyMember = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Family member', await CustomerDataService.familyMember(String(req.params.memberId)));
};

export const agency = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Agency', await CustomerDataService.agency());
};
