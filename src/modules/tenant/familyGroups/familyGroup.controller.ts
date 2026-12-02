/**
 * HTTP handlers for family groups (/api/v1/app/family-groups). Tenant and actor come from
 * tenantContext; rules live in FamilyGroupService.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import { indiaDay, sendCsv } from '../../../core/http/csv.js';
import * as FamilyGroupService from './familyGroup.service.js';
import * as FamilyMatch from './familyMatch.service.js';
import { ExportFamilyGroupsQuery, ListFamilyGroupsQuery } from './familyGroup.validation.js';

const actor = (req: Request) => new Types.ObjectId(req.auth!.sub);
const id = (req: Request) => String(req.params.id);

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await FamilyGroupService.list(validatedQuery<ListFamilyGroupsQuery>(req));
  ApiResponse.success(res, 'Family groups', r.groups, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};
export const options = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Family groups', await FamilyGroupService.options());
};
export const get = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Family group', await FamilyGroupService.get(id(req)));
};
export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, 'Family group created', await FamilyGroupService.create(req.body, actor(req)));
};
export const update = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Family group saved', await FamilyGroupService.update(id(req), req.body, actor(req)));
};
export const remove = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Family group deleted', await FamilyGroupService.remove(id(req), actor(req)));
};
export const addMember = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Member added', await FamilyGroupService.addMember(id(req), req.body, actor(req)));
};
export const updateMember = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Member saved', await FamilyGroupService.updateMember(id(req), String(req.params.memberId), req.body, actor(req)));
};
export const removeMember = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Member removed', await FamilyGroupService.removeMember(id(req), String(req.params.memberId), actor(req)));
};
export const assignPolicy = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy added to the group', await FamilyGroupService.assignPolicy(id(req), req.body.policyId, actor(req)));
};
export const removePolicy = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Policy removed from the group', await FamilyGroupService.removePolicy(id(req), String(req.params.policyId), actor(req)));
};

export const summary = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Family group figures', await FamilyGroupService.summary());
};
export const exportCsv = async (req: Request, res: Response): Promise<void> => {
  const { rows, truncated } = await FamilyGroupService.exportRows(validatedQuery<ExportFamilyGroupsQuery>(req));
  sendCsv(res, `family-groups-${indiaDay(new Date())}.csv`, rows, truncated);
};
export const setPrimaryMember = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Primary member set', await FamilyGroupService.setPrimaryMember(id(req), req.body.memberId, actor(req)));
};
export const suggestions = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Family suggestions', await FamilyMatch.suggestGroups(req.body));
};
export const groupSuggestions = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Suggested members and policies', await FamilyMatch.suggestForGroup(id(req)));
};
export const discover = async (_req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Suggested households', await FamilyMatch.discoverHouseholds());
};
export const ignoreHousehold = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Suggestion hidden', await FamilyMatch.ignoreHousehold(req.body.key, req.body.customerIds));
};
export const peopleSuggestions = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, 'Suggested members and policies', await FamilyMatch.suggestForPeople(req.body.customerIds));
};
