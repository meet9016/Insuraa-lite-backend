import { Policy } from '../policy/policy.model.js';
import { Customer } from '../customer/customer.model.js';

export interface DashboardMetrics {
  totalCustomers: number;
  totalPolicies: number;
  activePolicies: number;
  expiredPolicies: number;
  totalPremiumAmount: number;
  policyTypeDistribution: { type: string; count: number }[];
  recentPolicies: unknown[];
  upcomingRenewalsCount: number;
}

export class DashboardService {
  static async getMetrics(): Promise<DashboardMetrics> {
    const now = new Date();
    const thirtyDaysFromNow = new Date();
    thirtyDaysFromNow.setDate(now.getDate() + 30);

    const [
      totalCustomers,
      totalPolicies,
      activePolicies,
      expiredPolicies,
      premiumAggregate,
      policyTypes,
      recentPolicies,
      upcomingRenewalsCount,
    ] = await Promise.all([
      Customer.countDocuments(),
      Policy.countDocuments(),
      Policy.countDocuments({ status: 'Active' }),
      Policy.countDocuments({ status: 'Expired' }),
      Policy.aggregate([
        { $match: { status: { $ne: 'Cancelled' } } },
        { $group: { _id: null, totalPremium: { $sum: '$premiumAmount' } } },
      ]),
      Policy.aggregate([
        { $group: { _id: '$policyType', count: { $sum: 1 } } },
        { $project: { type: '$_id', count: 1, _id: 0 } },
        { $sort: { count: -1 } },
      ]),
      Policy.find()
        .populate('customerId', 'name email')
        .sort({ createdAt: -1 })
        .limit(5),
      Policy.countDocuments({
        endDate: { $gte: now, $lte: thirtyDaysFromNow },
        status: { $in: ['Active', 'Expiring Soon'] },
      }),
    ]);

    const totalPremiumAmount = premiumAggregate[0]?.totalPremium || 0;

    return {
      totalCustomers,
      totalPolicies,
      activePolicies,
      expiredPolicies,
      totalPremiumAmount,
      policyTypeDistribution: policyTypes,
      recentPolicies,
      upcomingRenewalsCount,
    };
  }
}

