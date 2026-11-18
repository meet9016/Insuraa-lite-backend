/**
 * `npm run crm:backfill-activity [-- --apply]`
 *
 * Fills the new "last login" of clients and of their users (tenant.activity, membership
 * lastLoginAt / lastActiveAt) from what was recorded before tracking existed: user.lastLoginAt.
 * That value is per person, not per company, so it is used ONLY for people who belong to exactly
 * one company (then it is that company's login). People in several companies are skipped rather
 * than guessed; their companies fill in at their next sign-in. Values only move forward ($max),
 * so running it again, or after new sign-ins, never makes anything older.
 *
 * Without --apply it only prints what it would write (dry run). Production also needs
 * --confirm-production. Never touches client databases.
 */
import { Types } from 'mongoose';
import { env } from '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { runAsPlatform } from '../core/context/requestContext.js';
import '../modules/platform/models.js';
import { Membership } from '../modules/platform/memberships/membership.model.js';
import { Tenant } from '../modules/platform/tenants/tenant.model.js';
import { User } from '../modules/platform/users/user.model.js';
import { flag } from './cliArgs.js';

const main = async () => {
  const apply = flag('apply');
  if (apply && env.APP_ENV === 'production' && !flag('confirm-production')) throw new Error('Production needs --confirm-production.');
  await connectDatabase();
  await runAsPlatform(async () => {
    // People with exactly one membership (any status), and that membership.
    const single = await Membership.aggregate<{ _id: Types.ObjectId; membershipId: Types.ObjectId; tenantId: Types.ObjectId }>([
      { $group: { _id: '$userId', count: { $sum: 1 }, membershipId: { $first: '$_id' }, tenantId: { $first: '$tenantId' } } },
      { $match: { count: 1 } },
    ]);
    const users = await User.find({ _id: { $in: single.map((s) => s._id) }, lastLoginAt: { $ne: null } }).select('lastLoginAt').lean();
    const loginOf = new Map(users.map((u) => [u._id.toString(), u.lastLoginAt!]));
    const rows = single.filter((s) => loginOf.has(s._id.toString()));
    console.log(`${rows.length} user(s) in exactly one company with a recorded login. ${apply ? 'Applying.' : 'DRY RUN (add --apply to write).'}`);

    const latestByTenant = new Map<string, Date>();
    for (const r of rows) {
      const at = loginOf.get(r._id.toString())!;
      const k = r.tenantId.toString();
      if (!latestByTenant.has(k) || latestByTenant.get(k)! < at) latestByTenant.set(k, at);
      if (apply) await Membership.updateOne({ _id: r.membershipId }, { $max: { lastLoginAt: at, lastActiveAt: at } });
    }
    for (const [tenantId, at] of latestByTenant) {
      console.log(`  client ${tenantId}: last login ${at.toISOString()}`);
      if (apply) await Tenant.updateOne({ _id: tenantId }, { $max: { 'activity.lastLoginAt': at, 'activity.lastActiveAt': at } });
    }
    console.log(`${latestByTenant.size} client(s) ${apply ? 'updated' : 'would be updated'}.`);
  });
  await disconnectDatabase();
};

main().catch(async (error) => {
  console.error('❌', (error as Error).message);
  await disconnectDatabase().catch(() => undefined);
  process.exit(1);
});
