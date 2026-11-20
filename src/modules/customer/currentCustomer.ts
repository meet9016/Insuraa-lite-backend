/**
 * The customer of the current customer app request (set by customerContext). Every customer-app
 * service filters its queries with ownerFilter() so a customer only ever reads their own records
 * inside the agency the token is bound to. Fails closed outside a customer request.
 */
import { getContext } from '../../core/context/requestContext.js';

export const currentCustomer = () => {
  const customer = getContext()?.customer;
  if (!customer) throw new Error('Not a customer app request.');
  return customer;
};

/** Filter for tenant records owned by the current customer ({ customerId }). */
export const ownerFilter = () => ({ customerId: currentCustomer().customerId });
