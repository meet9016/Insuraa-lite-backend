import { Types } from 'mongoose';
import { Policy, IPolicy } from './policy.model.js';
import { Customer } from '../customer/customer.model.js';
import { CreatePolicyInput, UpdatePolicyInput } from './policy.validation.js';
import { ApiError } from '../../utils/apiError.js';

export class PolicyService {
  static async createPolicy(input: CreatePolicyInput, userId: string): Promise<IPolicy> {
    const customer = await Customer.findById(input.customerId);
    if (!customer) {
      throw ApiError.notFound('Customer not found with the provided customerId');
    }

    const existingPolicy = await Policy.findOne({
      policyNumber: input.policyNumber.toUpperCase(),
    });
    if (existingPolicy) {
      throw ApiError.conflict('A policy with this policy number already exists');
    }

    const policy = new Policy({
      ...input,
      policyNumber: input.policyNumber.toUpperCase(),
      customerId: new Types.ObjectId(input.customerId),
      startDate: new Date(input.startDate),
      endDate: new Date(input.endDate),
      createdBy: new Types.ObjectId(userId),
    });

    return await policy.save();
  }

  static async getPolicies(options: {
    page?: number;
    limit?: number;
    search?: string;
    status?: string;
    policyType?: string;
    customerId?: string;
  }): Promise<{ policies: IPolicy[]; total: number; totalPages: number }> {
    const page = options.page && options.page > 0 ? options.page : 1;
    const limit = options.limit && options.limit > 0 ? options.limit : 10;
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = {};

    if (options.status) {
      query.status = options.status;
    }

    if (options.policyType) {
      query.policyType = options.policyType;
    }

    if (options.customerId) {
      query.customerId = new Types.ObjectId(options.customerId);
    }

    if (options.search) {
      query.$or = [
        { policyNumber: { $regex: options.search, $options: 'i' } },
        { insurerName: { $regex: options.search, $options: 'i' } },
        { planName: { $regex: options.search, $options: 'i' } },
      ];
    }

    const [policies, total] = await Promise.all([
      Policy.find(query)
        .populate('customerId', 'name email phone')
        .populate('createdBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Policy.countDocuments(query),
    ]);

    return {
      policies,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  static async getPolicyById(id: string): Promise<IPolicy> {
    const policy = await Policy.findById(id)
      .populate('customerId', 'name email phone address')
      .populate('createdBy', 'name email');

    if (!policy) {
      throw ApiError.notFound('Policy not found');
    }
    return policy;
  }

  static async updatePolicy(id: string, input: UpdatePolicyInput): Promise<IPolicy> {
    if (input.policyNumber) {
      const existing = await Policy.findOne({
        policyNumber: input.policyNumber.toUpperCase(),
        _id: { $ne: id },
      });
      if (existing) {
        throw ApiError.conflict('Another policy with this policy number already exists');
      }
    }

    if (input.customerId) {
      const customer = await Customer.findById(input.customerId);
      if (!customer) {
        throw ApiError.notFound('Target customer not found');
      }
    }

    const updatePayload: Record<string, unknown> = { ...input };
    if (input.policyNumber) {
      updatePayload.policyNumber = input.policyNumber.toUpperCase();
    }
    if (input.startDate) {
      updatePayload.startDate = new Date(input.startDate);
    }
    if (input.endDate) {
      updatePayload.endDate = new Date(input.endDate);
    }

    const updated = await Policy.findByIdAndUpdate(
      id,
      { $set: updatePayload },
      { new: true, runValidators: true }
    )
      .populate('customerId', 'name email phone')
      .populate('createdBy', 'name email');

    if (!updated) {
      throw ApiError.notFound('Policy not found');
    }
    return updated;
  }

  static async deletePolicy(id: string): Promise<void> {
    const policy = await Policy.findByIdAndDelete(id);
    if (!policy) {
      throw ApiError.notFound('Policy not found');
    }
  }

  static async getExpiringPolicies(days = 30): Promise<IPolicy[]> {
    const now = new Date();
    const future = new Date();
    future.setDate(now.getDate() + days);

    return await Policy.find({
      endDate: { $gte: now, $lte: future },
      status: { $in: ['Active', 'Expiring Soon'] },
    })
      .populate('customerId', 'name email phone')
      .sort({ endDate: 1 })
      .limit(10);
  }
}

