/**
 * The agency's record of the signed-in customer (read-only in the app; changes go through the agency).
 * Reads only the Customer record the link points to, in the agency the token is bound to.
 */
import { tenantModels } from '../../core/db/tenantModels.js';
import { getTenantId } from '../../core/context/requestContext.js';
import { showMobile } from '../../core/validation/contact.js';
import { Tenant } from '../platform/tenants/tenant.model.js';
import { currentCustomer } from './currentCustomer.js';

const dateOnly = (d?: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export const get = async () => {
  const { customerId } = currentCustomer();
  const [customer, tenant] = await Promise.all([
    tenantModels().Customer.findById(customerId).select('name email phone phoneDigits dateOfBirth gender address').lean(),
    Tenant.findById(getTenantId()).select('name').lean(),
  ]);
  if (!customer) throw new Error('Linked customer record missing');
  return {
    agency: { name: tenant?.name ?? '' },
    name: customer.name,
    email: customer.email ?? null,
    phone: customer.phoneDigits ? showMobile(customer.phoneDigits) : customer.phone,
    dateOfBirth: dateOnly(customer.dateOfBirth),
    gender: customer.gender ?? null,
    address: customer.address ?? null,
  };
};
