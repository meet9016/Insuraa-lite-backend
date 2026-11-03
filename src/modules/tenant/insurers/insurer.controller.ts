/**
 * HTTP handlers for the company's insurance companies and plans (/api/v1/app/insurers).
 * The tenant comes from tenantContext; rules live in InsurerService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import * as InsurerService from './insurer.service.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);

export const list = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Insurance companies', await InsurerService.list());
};

export const addCompany = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Insurance company added', await InsurerService.addCompany(req.body.name, actor(req)));
};

export const addPlan = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Plan added', await InsurerService.addPlan(String(req.params.id), req.body.name, actor(req)));
};

export const removeCompany = async (req: Request, res: Response): Promise<void> => {
  await InsurerService.removeCompany(String(req.params.id));
  ApiResponse.success(res, 'Insurance company removed', null);
};

export const removePlan = async (req: Request, res: Response): Promise<void> => {
  await InsurerService.removePlan(String(req.params.id), String(req.params.planId));
  ApiResponse.success(res, 'Plan removed', null);
};
