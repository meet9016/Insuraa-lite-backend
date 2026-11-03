/**
 * Plan catalogue logic.
 *
 * Used by the super admin plan controller (all plans, create, update) and by the
 * client billing page (active public plans only).
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { Plan } from './plan.model.js';
import { CreatePlanBody, UpdatePlanBody } from './plan.validation.js';

export const listAll = async () => {
  return Plan.find().sort({ sortOrder: 1, priceInPaise: 1 }).lean();
};

/** Plans a client may choose on the billing page. */
export const listPublic = async () => {
  return Plan.find({ isActive: true, isPublic: true }).sort({ sortOrder: 1, priceInPaise: 1 }).lean();
};

export const create = async (input: CreatePlanBody) => {
  return Plan.create(input);
};

export const update = async (id: string, input: UpdatePlanBody) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid plan id.');
  const plan = await Plan.findByIdAndUpdate(id, { $set: input }, { returnDocument: 'after', runValidators: true });
  if (!plan) throw ApiError.notFound('Plan not found.');
  return plan;
};
