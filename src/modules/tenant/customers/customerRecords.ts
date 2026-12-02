/**
 * Which notes and files of a customer the current member may see. Every read and write of
 * customerNotes and customerFiles goes through recordScope().
 *
 * Staff: all of them. An agent may reach a customer through one policy only, so they see:
 *   - records about a policy they can see,
 *   - general records (no policy) of customers they own,
 *   - general records they made themselves.
 * Records about other agents' policies, and the company's general notes and KYC files on a customer
 * the agent does not own, stay hidden ("not found").
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { policyScope, scopeAgentIds } from '../policies/policyAccess.js';
import { assertCustomerAccess, ownsCustomer } from './customerAccess.js';

/** The customer (lean), if the member may see it; else 404. */
export const accessibleCustomer = async (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid customer id.');
  await assertCustomerAccess(id);
  const customer = await tenantModels().Customer.findById(id).lean();
  if (!customer) throw ApiError.notFound('Customer not found');
  return customer;
};

/** Filter for the notes / files of these customers (which the member must already be allowed to see). */
export const recordScope = async (customerIds: Types.ObjectId[]): Promise<Record<string, unknown>> => {
  const mine = { customerId: { $in: customerIds } };
  if (!scopeAgentIds()) return mine;
  const { Policy, Customer } = tenantModels();
  const [policyIds, customers] = await Promise.all([
    Policy.distinct('_id', { ...policyScope(), customerId: { $in: customerIds } }),
    Customer.find({ _id: { $in: customerIds } }).select('ownerAgentId').lean(),
  ]);
  const owned = customers.filter((c) => ownsCustomer(c)).map((c) => c._id);
  return { $and: [mine, { $or: [{ policyId: { $in: policyIds } }, { policyId: null, customerId: { $in: owned } }, { policyId: null, createdBy: getContext()?.userId }] }] };
};

/** The policy, checked to be one of this customer's that the member may see. */
export const customerPolicy = async (customerId: Types.ObjectId, policyId?: string | null) => {
  if (!policyId) return null;
  const policy = await tenantModels().Policy.findOne({ _id: new Types.ObjectId(policyId), customerId, ...policyScope() }).select('policyNumber status agentId').lean();
  if (!policy) throw ApiError.badRequest('That policy was not found for this customer.', 'POLICY_NOT_FOUND');
  return policy;
};
