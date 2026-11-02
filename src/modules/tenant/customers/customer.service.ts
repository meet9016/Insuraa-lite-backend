/**
 * Customer business logic for the current tenant: create (with plan-limit check), list with
 * search and paging, get, update and delete.
 *
 * Models come from tenantModels(): the tenant's own database (READY) or the shared legacy
 * collection (LEGACY_SHARED), chosen by tenantContext from the verified token and membership.
 * tenantScopePlugin still filters by tenantId as a second layer. Creator names are looked up in
 * the platform database (attachUsers), not populated across databases.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { TenantService } from '../../platform/tenants/tenant.service.js';
import { ICustomer } from './customer.model.js';
import { CreateCustomerInput, UpdateCustomerInput, ListCustomersQuery } from './customer.validation.js';

/** Escape user input before putting it in a regex. */
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const assertId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid customer id.');
};

/** There is no tenantId parameter on purpose: the context decides. */
export class CustomerService {
  static async create(input: CreateCustomerInput, userId: Types.ObjectId): Promise<ICustomer> {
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
  }

  static async list(q: ListCustomersQuery) {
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
  }

  static async getById(id: string) {
    assertId(id);
    const customer = await tenantModels().Customer.findById(id).lean();
    if (!customer) throw ApiError.notFound('Customer not found');
    return (await attachUsers([customer], ['createdBy']))[0];
  }

  static async update(id: string, input: UpdateCustomerInput) {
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

    const updated = await Customer.findByIdAndUpdate(id, { $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { returnDocument: 'after', runValidators: true }).lean();
    if (!updated) throw ApiError.notFound('Customer not found');
    return (await attachUsers([updated], ['createdBy']))[0];
  }

  static async remove(id: string): Promise<void> {
    assertId(id);
    const { Customer, Policy } = tenantModels();
    if (await Policy.exists({ customerId: new Types.ObjectId(id) })) {
      throw ApiError.conflict('This customer has policies. Cancel or remove them first.', 'CUSTOMER_HAS_POLICIES');
    }
    const deleted = await Customer.findByIdAndDelete(id);
    if (!deleted) throw ApiError.notFound('Customer not found');
    await TenantService.releaseQuota(deleted.tenantId, 'customers');
  }
}
