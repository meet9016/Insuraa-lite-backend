/**
 * `npm run seed`: DESTRUCTIVE. Deletes all data in the database named in PLATFORM_MONGODB_URI and loads
 * demo data (super admin, plans, a paid client, a trial client, one staff member shared by both,
 * and sample customers). Use only on an empty development database.
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import '../modules/platform/models.js';
import { runAsPlatform, runWithContext } from '../core/context/requestContext.js';
import { User } from '../modules/platform/users/user.model.js';
import { Tenant } from '../modules/platform/tenants/tenant.model.js';
import { Membership } from '../modules/platform/memberships/membership.model.js';
import { Plan } from '../modules/platform/plans/plan.model.js';
import '../modules/platform/billing/subscription.model.js';
import '../modules/platform/billing/payment.model.js';
import * as TenantService from '../modules/platform/tenants/tenant.service.js';
import * as BillingService from '../modules/platform/billing/billing.service.js';
import { Customer } from '../modules/tenant/customers/customer.model.js';

/**
 * Demo data. WARNING: deletes everything in the database named in PLATFORM_MONGODB_URI.
 *
 *  superadmin@insuraa.com  / password123   → super admin panel
 *  owner1@insuraa.com      / password123   → Client One (paid plan)
 *  owner2@insuraa.com      / password123   → Client Two (on trial)
 *  staff@insuraa.com       / password123   → staff in BOTH clients (shows the workspace picker)
 *  sales@insuraa.com       / password123   → Insuraa sales executive (Super Admin panel, CRM), looks after Client One
 */
const PASSWORD = 'password123';

const seed = async () => {
  if (env.APP_ENV === 'production') throw new Error('npm run seed is disabled when APP_ENV=production.');
  await connectDatabase();
  console.log('🌱 Seeding Insuraa Lite (multi-tenant)...');

  await runAsPlatform(async () => {
    // Every platform collection (audit logs are append-only through the model, so the driver is used here).
    for (const name of mongoose.modelNames()) await mongoose.model(name).collection.deleteMany({});
    for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes(); // also drops old indexes

    await User.create({ name: 'Super Admin', email: 'superadmin@insuraa.com', password: PASSWORD, isSuperAdmin: true });

    const [, pro] = await Plan.create([
      { code: 'silver_yearly', name: 'Silver', priceInPaise: 999900, interval: 'year', limits: { maxUsers: 5, policyCredits: 1000 }, features: ['customers'], sortOrder: 1 },
      { code: 'gold_yearly', name: 'Gold', priceInPaise: 2499900, interval: 'year', limits: { maxUsers: 15, policyCredits: 5000 }, features: ['customers', 'reports'], sortOrder: 2 },
      { code: 'platinum_yearly', name: 'Platinum', priceInPaise: 4499900, interval: 'year', limits: { maxUsers: 30, policyCredits: 10000 }, features: ['customers', 'reports'], sortOrder: 3 },
    ]);

    const one = await TenantService.createTenantWithOwner({
      tenantName: 'Client One Insurance',
      owner: { name: 'Owner One', email: 'owner1@insuraa.com', password: PASSWORD },
      enforceSingleTrial: false,
    });
    const two = await TenantService.createTenantWithOwner({
      tenantName: 'Client Two Brokers',
      owner: { name: 'Owner Two', email: 'owner2@insuraa.com', password: PASSWORD },
      enforceSingleTrial: false,
    });

    // Client One converts from trial to paid.
    await BillingService.activatePlan({
      tenantId: one.tenant._id,
      planId: pro._id,
      gateway: 'manual',
      payment: { amountInPaise: pro.priceInPaise, note: 'Seed payment' },
    });

    // One staff member shared by both clients.
    const staff = await User.create({ name: 'Ramesh Patel', email: 'staff@insuraa.com', password: PASSWORD });
    for (const t of [one.tenant, two.tenant]) {
      await TenantService.consumeQuota(t._id, 'users');
      await Membership.create({ userId: staff._id, tenantId: t._id, role: 'staff', status: 'active', joinedAt: new Date() });
    }

    // Customers are created inside each tenant's context, exactly like a real request.
    const samples = [
      { tenant: one.tenant, by: one.owner, rows: [['Aarav Patel', 'aarav.patel@example.com', '+91 9823456789'], ['Priya Mehta', 'priya.mehta@example.com', '+91 9876501234']] },
      { tenant: two.tenant, by: two.owner, rows: [['Vikram Singh', 'vikram.singh@example.com', '+91 9123456780'], ['Aarav Patel', 'aarav.patel@example.com', '+91 9823456789']] },
    ];
    for (const s of samples) {
      await runWithContext({ tenantId: s.tenant._id, userId: s.by._id }, async () => {
        for (const [name, email, phone] of s.rows) {
          await TenantService.consumeQuota(s.tenant._id, 'customers');
          await Customer.create({ name, email, phone, status: 'Active', createdBy: s.by._id });
        }
      });
    }

    // Insuraa's own sales executive (platform staff, never a client member), assigned Client One.
    const sales = await User.create({ name: 'Neha Sharma', email: 'sales@insuraa.com', password: PASSWORD, platformRole: 'sales_executive', trialUsed: true });
    await Tenant.updateOne({ _id: one.tenant._id }, { $set: { 'crm.assignedStaffId': sales._id, 'crm.assignedAt': new Date() } });
  });

  console.log('✅ Seed done. Logins (password: password123):');
  console.log('   superadmin@insuraa.com  → super admin panel');
  console.log('   owner1@insuraa.com      → Client One (Pro plan)');
  console.log('   owner2@insuraa.com      → Client Two (trial)');
  console.log('   staff@insuraa.com       → both clients (workspace picker)');
  console.log('   sales@insuraa.com       → sales executive in the Super Admin panel (Client One assigned)');
};

seed()
  .catch((error) => {
    console.error('❌ Seed failed:', error);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
