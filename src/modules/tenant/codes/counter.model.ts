/**
 * Counter schema (tenant business data): the last number given out for each kind of code
 * (customer ids CUS-1001, group codes GRP-1001). Numbers only go up, so the code of a deleted record
 * is never given to another one. Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export interface ICounter {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  key: string;
  value: number;
}

export const counterSchema = new Schema<ICounter>({
  key: { type: String, required: true, maxlength: 40 },
  value: { type: Number, required: true, default: 0 },
});

counterSchema.plugin(tenantScopePlugin);
counterSchema.index({ tenantId: 1, key: 1 }, { unique: true });
