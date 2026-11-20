/**
 * Runs code against ONE agency's own database from outside a request of that agency (customer app
 * activation, customerContext). Same approach as the customer portal (portal.service.ts inCompany):
 * the agency's business models are resolved with resolveModels() and the code runs in a request
 * context bound to that tenant, so tenantScopePlugin filters every query to it.
 * `customer` marks the context as a customer app context (staff access helpers then refuse to run).
 */
import { Types } from 'mongoose';
import { runWithContext } from '../../../core/context/requestContext.js';
import { resolveModels } from '../../../core/middlewares/tenantContext.middleware.js';
import { ITenant } from '../tenants/tenant.model.js';
import { agencyUnavailable } from './customerLink.service.js';

export const inAgency = async <T>(tenant: ITenant, fn: () => Promise<T>, customer?: { accountId: Types.ObjectId; customerId: Types.ObjectId; linkId: Types.ObjectId }): Promise<T> => {
  const models = await resolveModels(tenant).catch(() => {
    throw agencyUnavailable('preparing');
  });
  return runWithContext({ tenantId: tenant._id, models, permissions: [], ...(customer ? { customer } : {}) }, fn);
};
