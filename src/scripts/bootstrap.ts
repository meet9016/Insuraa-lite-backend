/**
 * `npm run bootstrap`: prepares an empty (or existing) database for real use. NON-destructive.
 *
 * - creates every collection's indexes (syncIndexes)
 * - creates the super admin from SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD / SUPERADMIN_NAME
 *   if no user with that email exists (an existing user is left untouched)
 * - creates the default plans (Starter, Pro, Pro yearly) if no plans exist
 *
 * Run it once after creating a database or after `npm run db:reset`. Safe to run again.
 * Unlike `npm run seed`, it creates no demo clients or customers.
 */
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import '../modules/platform/models.js';
import { runAsPlatform } from '../core/context/requestContext.js';
import { User } from '../modules/platform/users/user.model.js';
import { Plan } from '../modules/platform/plans/plan.model.js';

const DEFAULT_PLANS = [
  { code: 'starter_monthly', name: 'Starter', priceInPaise: 99900, interval: 'month' as const, limits: { maxUsers: 3, maxCustomers: 500 }, features: ['customers'], sortOrder: 1 },
  { code: 'pro_monthly', name: 'Pro', priceInPaise: 249900, interval: 'month' as const, limits: { maxUsers: 10, maxCustomers: 5000 }, features: ['customers', 'reports'], sortOrder: 2 },
  { code: 'pro_yearly', name: 'Pro (yearly)', priceInPaise: 2499000, interval: 'year' as const, limits: { maxUsers: 10, maxCustomers: 5000 }, features: ['customers', 'reports'], sortOrder: 3 },
];

const bootstrap = async () => {
  const email = process.env.SUPERADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SUPERADMIN_PASSWORD;
  const name = process.env.SUPERADMIN_NAME?.trim() || 'Super Admin';
  if (!email || !password || password.length < 8) {
    throw new Error('Set SUPERADMIN_EMAIL and SUPERADMIN_PASSWORD (8+ characters) to run bootstrap.');
  }

  await connectDatabase();
  await runAsPlatform(async () => {
    for (const name of mongoose.modelNames()) await mongoose.model(name).syncIndexes();
    console.log('✅ Indexes ready');

    const existing = await User.findOne({ email });
    if (existing) {
      console.log(`ℹ️  ${email} already exists (left unchanged; super admin: ${existing.isSuperAdmin})`);
    } else {
      await User.create({ name, email, password, isSuperAdmin: true });
      console.log(`✅ Super admin created: ${email}`);
    }

    if (await Plan.estimatedDocumentCount()) {
      console.log('ℹ️  Plans already exist (left unchanged)');
    } else {
      await Plan.create(DEFAULT_PLANS);
      console.log(`✅ ${DEFAULT_PLANS.length} default plans created`);
    }
  });
};

bootstrap()
  .catch((error) => {
    console.error('❌ Bootstrap failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
