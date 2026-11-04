/**
 * Customer business logic for the current tenant: create (with plan-limit check), list with
 * search and paging, get, update and delete. A masked mobile number never replaces a full one on
 * update (the full number is kept).
 *
 * Models come from tenantModels(): the tenant's own database (READY) or the shared legacy
 * collection (LEGACY_SHARED), chosen by tenantContext from the verified token and membership.
 * tenantScopePlugin still filters by tenantId as a second layer. Creator names are looked up in
 * the platform database (attachUsers), not populated across databases.
 *
 * There is no tenantId parameter on purpose: the context decides.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import * as TenantService from '../../platform/tenants/tenant.service.js';
import { mobileKeys, parseMobile } from '../../../core/validation/contact.js';
import { ICustomer } from './customer.model.js';
import { CreateCustomerInput, UpdateCustomerInput, ListCustomersQuery } from './customer.validation.js';

/** Escape user input before putting it in a regex. */
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const assertId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid customer id.');
};

export const create = async (input: CreateCustomerInput, userId: Types.ObjectId): Promise<ICustomer> => {
  const { Customer } = tenantModels();
  const email = input.email ? input.email.toLowerCase() : undefined;
  if (email && (await Customer.exists({ email }))) throw ApiError.conflict('Customer with this email already exists.');

  const tenantId = getTenantId()!;
  await TenantService.consumeQuota(tenantId, 'customers');
  try {
    const customer = await Customer.create({
      ...input,
      email,
      dateOfBirth: input.dateOfBirth ? new Date(input.dateOfBirth) : undefined,
      createdBy: userId,
    });
    return customer.toJSON() as ICustomer;
  } catch (error) {
    await TenantService.releaseQuota(tenantId, 'customers');
    throw error;
  }
};

export const list = async (q: ListCustomersQuery) => {
  const { Customer } = tenantModels();
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search.trim()), 'i');
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }

  const skip = (q.page - 1) * q.limit;
  const [customers, total] = await Promise.all([
    Customer.find(filter).sort({ createdAt: -1 }).skip(skip).limit(q.limit).lean(),
    Customer.countDocuments(filter),
  ]);
  return { customers: await attachUsers(customers, ['createdBy']), total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
};

export const getById = async (id: string) => {
  assertId(id);
  const customer = await tenantModels().Customer.findById(id).lean();
  if (!customer) throw ApiError.notFound('Customer not found');
  return (await attachUsers([customer], ['createdBy']))[0];
};

export const update = async (id: string, input: UpdateCustomerInput) => {
  assertId(id);
  const { Customer } = tenantModels();
  const { email: _email, ...rest } = input;
  const update: Record<string, unknown> = { ...rest };
  const unset: Record<string, ''> = {};
  if (input.email === '') unset.email = '';
  if (input.email) {
    update.email = input.email.toLowerCase();
    if (await Customer.exists({ email: update.email as string, _id: { $ne: new Types.ObjectId(id) } })) {
      throw ApiError.conflict('Another customer already exists with this email.');
    }
  }
  if (input.dateOfBirth) update.dateOfBirth = new Date(input.dateOfBirth);
  if (input.phone !== undefined) {
    // A masked number (e.g. from a policy PDF) never replaces a full one already on record.
    const current = await Customer.findById(id).select('phone').lean();
    if (!current) throw ApiError.notFound('Customer not found');
    const incoming = parseMobile(input.phone);
    const existing = parseMobile(current.phone);
    if (incoming?.masked && existing && !existing.masked) delete update.phone;
    else Object.assign(update, mobileKeys(input.phone));
  }

  const updated = await Customer.findByIdAndUpdate(id, { $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { returnDocument: 'after', runValidators: true }).lean();
  if (!updated) throw ApiError.notFound('Customer not found');
  return (await attachUsers([updated], ['createdBy']))[0];
};

export const remove = async (id: string): Promise<void> => {
  assertId(id);
  const { Customer, Policy } = tenantModels();
  if (await Policy.exists({ customerId: new Types.ObjectId(id) })) {
    throw ApiError.conflict('This customer has policies. Cancel or remove them first.', 'CUSTOMER_HAS_POLICIES');
  }
  const deleted = await Customer.findByIdAndDelete(id);
  if (!deleted) throw ApiError.notFound('Customer not found');
  await TenantService.releaseQuota(deleted.tenantId, 'customers');
};
