/**
 * HTTP handlers for policy credits (/api/v1/app/policy-credits). The company and the member come
 * from the token (tenantContext), never from the request.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import * as PolicyCredits from '../../platform/extractions/policyCredits.service.js';
import * as CreditsService from './credits.service.js';
import { AllocationBody } from './credits.validation.js';

const tenantIdOf = (req: Request) => req.tenant!._id as Types.ObjectId;

/** The signed-in member's credits: an agent's own allocation, or the company's pool. */
export const mine = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy credits', await PolicyCredits.forMember(tenantIdOf(req), req.membership!));
};

export const overview = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy credits', await CreditsService.overview(tenantIdOf(req)));
};

export const allocate = async (req: Request, res: Response): Promise<void> => {
  const { allocated } = req.body as AllocationBody;
  const result = await CreditsService.allocate(tenantIdOf(req), String(req.params.membershipId), allocated, new Types.ObjectId(req.auth!.sub));
  ApiResponse.success(res, 'Allocation saved', result);
};
