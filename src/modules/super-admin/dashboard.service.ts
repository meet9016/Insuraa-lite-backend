/**
 * Platform-wide numbers for the super admin dashboard and system page.
 *
 * Runs in platform context (cross-tenant). getDashboard: clients by lifecycle state, trials ending
 * in the next 3 days, clients waiting for a cleanup decision, conversions in the last 30 days, user totals, customer totals (from each
 * tenant's usage counter: customer data lives in separate tenant databases), workspace states and MRR.
 * getSystemInfo: process memory, uptime and per-collection document estimates.
 */
import mongoose from 'mongoose';
import { Tenant } from '../platform/tenants/tenant.model.js';
import { User } from '../platform/users/user.model.js';
import { Subscription } from '../platform/billing/subscription.model.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export class DashboardService {
  static async getDashboard() {
    const now = new Date();
    const [byStatus, trialsEndingSoon, convertedLast30Days, totalUsers, customerTotals, activeSubs, byWorkspace] = await Promise.all([
      Tenant.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$lifecycle.state', count: { $sum: 1 } } }]),
      Tenant.find({ 'lifecycle.state': { $in: ['ACTIVE_TRIAL', 'TRIAL_EXPIRING'] }, 'lifecycle.trialEndsAt': { $gte: now, $lte: new Date(now.getTime() + 3 * DAY_MS) } })
        .select('name slug lifecycle.trialEndsAt')
        .sort({ 'lifecycle.trialEndsAt': 1 })
        .limit(20)
        .lean(),
      Tenant.countDocuments({ 'lifecycle.convertedAt': { $gte: new Date(now.getTime() - 30 * DAY_MS) } }),
      User.countDocuments({ isSuperAdmin: false }),
      Tenant.aggregate<{ _id: null; total: number }>([{ $group: { _id: null, total: { $sum: '$usage.customers' } } }]),
      Subscription.find({ status: 'active' }).select('planSnapshot.priceInPaise planSnapshot.interval').lean(),
      Tenant.aggregate<{ _id: string | null; count: number }>([{ $group: { _id: '$infra.status', count: { $sum: 1 } } }]),
    ]);
    const totalCustomers = customerTotals[0]?.total ?? 0;

    // Monthly recurring revenue, yearly plans spread over 12 months.
    const mrrInPaise = activeSubs.reduce((sum, s) => {
      const price = s.planSnapshot?.priceInPaise ?? 0;
      return sum + (s.planSnapshot?.interval === 'year' ? Math.round(price / 12) : price);
    }, 0);

    return {
      tenantsByStatus: Object.fromEntries(byStatus.map((s) => [s._id, s.count])),
      trialsEndingSoon: trialsEndingSoon.map((t) => ({ _id: t._id, name: t.name, slug: t.slug, trialEndsAt: t.lifecycle?.trialEndsAt ?? null })),
      convertedLast30Days,
      totalUsers,
      totalCustomers,
      workspacesByStatus: Object.fromEntries(byWorkspace.map((s) => [s._id ?? 'LEGACY_SHARED', s.count])),
      mrrInPaise,
    };
  }

  static async getSystemInfo() {
    const memory = process.memoryUsage();
    const db = mongoose.connection.db;
    const collections = db
      ? await Promise.all(
          (await db.listCollections().toArray()).map(async (c) => ({
            name: c.name,
            count: await db.collection(c.name).estimatedDocumentCount(),
          }))
        )
      : [];
    return {
      server: { nodeVersion: process.version, platform: process.platform, uptimeSeconds: Math.floor(process.uptime()) },
      memoryMb: {
        heapUsed: Math.round(memory.heapUsed / 1048576),
        heapTotal: Math.round(memory.heapTotal / 1048576),
        rss: Math.round(memory.rss / 1048576),
      },
      database: {
        status: mongoose.connection.readyState === 1 ? 'Connected' : 'Disconnected',
        name: mongoose.connection.name,
        collections,
      },
    };
  }
}
