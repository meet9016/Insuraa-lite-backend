/**
 * `npm run bootstrap`: prepares an empty (or existing) database for real use. NON-destructive.
 *
 * - creates every collection's indexes (syncIndexes)
 * - creates the super admin from SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD / SUPERADMIN_NAME
 *   if no user with that email exists (an existing user is left untouched)
 * - creates the default yearly plans (Silver 1,000 / Gold 5,000 / Platinum 10,000 policy credits)
 *   that don't exist yet (by code; existing plans are never changed; set prices in Super Admin → Plans)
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

/** Placeholder prices: review them in Super Admin → Plans before selling (a sold plan's price can't change). */
export const DEFAULT_PLANS = [
  { code: 'silver_yearly', name: 'Silver', description: '1,000 policy uploads a year', priceInPaise: 999900, interval: 'year' as const, limits: { maxUsers: 5, policyCredits: 1000 }, features: ['customers'], sortOrder: 1 },
  { code: 'gold_yearly', name: 'Gold', description: '5,000 policy uploads a year', priceInPaise: 2499900, interval: 'year' as const, limits: { maxUsers: 15, policyCredits: 5000 }, features: ['customers', 'reports'], sortOrder: 2 },
  { code: 'platinum_yearly', name: 'Platinum', description: '10,000 policy uploads a year', priceInPaise: 4499900, interval: 'year' as const, limits: { maxUsers: 30, policyCredits: 10000 }, features: ['customers', 'reports'], sortOrder: 3 },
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

    const existingCodes = new Set((await Plan.find({ code: { $in: DEFAULT_PLANS.map((p) => p.code) } }).select('code').lean()).map((p) => p.code));
    const missing = DEFAULT_PLANS.filter((p) => !existingCodes.has(p.code));
    if (missing.length) {
      await Plan.create(missing);
      console.log(`✅ Default plans created: ${missing.map((p) => p.name).join(', ')} (review their prices in Super Admin → Plans)`);
    } else {
      console.log('ℹ️  Default plans already exist (left unchanged)');
    }
  });
};

bootstrap()
  .catch((error) => {
    console.error('❌ Bootstrap failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
