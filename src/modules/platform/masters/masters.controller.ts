/**
 * HTTP handlers for the platform masters (Super Admin). Rules live in masters.service.ts.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import * as Masters from './masters.service.js';
import { matchInsurer } from './masters.match.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);
const id = (req: Request) => String(req.params.id);

export const listGroups = async (_req: Request, res: Response) => ApiResponse.success(res, 'Insurer groups', await Masters.listGroups());
export const createGroup = async (req: Request, res: Response) => ApiResponse.created(res, 'Group added', await Masters.createGroup(req.body, actor(req)));
export const updateGroup = async (req: Request, res: Response) => ApiResponse.success(res, 'Group saved', await Masters.updateGroup(id(req), req.body, actor(req)));
export const listInsurers = async (req: Request, res: Response) => ApiResponse.success(res, 'Insurers', await Masters.listInsurers(req.query as Record<string, string>));
export const match = async (req: Request, res: Response) => ApiResponse.success(res, 'Match', await matchInsurer(req.body.name));
export const createInsurer = async (req: Request, res: Response) => ApiResponse.created(res, 'Insurer added', await Masters.createInsurer(req.body, actor(req)));
export const updateInsurer = async (req: Request, res: Response) => ApiResponse.success(res, 'Insurer saved', await Masters.updateInsurer(id(req), req.body, actor(req)));
export const listTypes = async (_req: Request, res: Response) => ApiResponse.success(res, 'Insurance types', await Masters.listTypes());
export const createType = async (req: Request, res: Response) => ApiResponse.created(res, 'Insurance type added', await Masters.createType(req.body, actor(req)));
export const updateType = async (req: Request, res: Response) => ApiResponse.success(res, 'Insurance type saved', await Masters.updateType(id(req), req.body, actor(req)));
