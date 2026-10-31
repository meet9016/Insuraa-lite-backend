import { Model, Types } from 'mongoose';
import { Customer, ICustomer } from '../models/customer.model.js';
import { CreateCustomerInput, UpdateCustomerInput } from '../validations/customer.validation.js';
import { ApiError } from '../utils/apiError.js';

export class CustomerService {
  static async createCustomer(
    input: CreateCustomerInput,
    userId: string,
    CustomerModel: Model<ICustomer> = Customer
  ): Promise<ICustomer> {
    const existing = await CustomerModel.findOne({ email: input.email.toLowerCase() });
    if (existing) {
      throw ApiError.conflict('Customer with this email already exists.');
    }

    const customer = new CustomerModel({
      ...input,
      email: input.email.toLowerCase(),
      dateOfBirth: input.dateOfBirth ? new Date(input.dateOfBirth) : undefined,
      createdBy: new Types.ObjectId(userId),
    });

    return await customer.save();
  }

  static async getCustomers(
    options: {
      page?: number;
      limit?: number;
      search?: string;
      status?: string;
    },
    CustomerModel: Model<ICustomer> = Customer
  ): Promise<{ customers: ICustomer[]; total: number; totalPages: number }> {
    const page = options.page && options.page > 0 ? options.page : 1;
    const limit = options.limit && options.limit > 0 ? options.limit : 10;
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = {};

    if (options.status) {
      query.status = options.status;
    }

    if (options.search) {
      query.$or = [
        { name: { $regex: options.search, $options: 'i' } },
        { email: { $regex: options.search, $options: 'i' } },
        { phone: { $regex: options.search, $options: 'i' } },
      ];
    }

    const [customers, total] = await Promise.all([
      CustomerModel.find(query)
        .populate('createdBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      CustomerModel.countDocuments(query),
    ]);

    return {
      customers,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  static async getCustomerById(
    id: string,
    CustomerModel: Model<ICustomer> = Customer
  ): Promise<ICustomer> {
    const customer = await CustomerModel.findById(id).populate('createdBy', 'name email');
    if (!customer) {
      throw ApiError.notFound('Customer not found');
    }
    return customer;
  }

  static async updateCustomer(
    id: string,
    input: UpdateCustomerInput,
    CustomerModel: Model<ICustomer> = Customer
  ): Promise<ICustomer> {
    if (input.email) {
      const existing = await CustomerModel.findOne({
        email: input.email.toLowerCase(),
        _id: { $ne: id },
      });
      if (existing) {
        throw ApiError.conflict('Another customer already exists with this email.');
      }
    }

    const updatePayload: Record<string, unknown> = { ...input };
    if (input.dateOfBirth) {
      updatePayload.dateOfBirth = new Date(input.dateOfBirth);
    }
    if (input.email) {
      updatePayload.email = input.email.toLowerCase();
    }

    const updated = await CustomerModel.findByIdAndUpdate(
      id,
      { $set: updatePayload },
      { new: true, runValidators: true }
    ).populate('createdBy', 'name email');

    if (!updated) {
      throw ApiError.notFound('Customer not found');
    }
    return updated;
  }

  static async deleteCustomer(
    id: string,
    CustomerModel: Model<ICustomer> = Customer
  ): Promise<void> {
    const customer = await CustomerModel.findByIdAndDelete(id);
    if (!customer) {
      throw ApiError.notFound('Customer not found');
    }
  }
}
