/**
 * `npm run credits:apply-plans [-- --apply]`: gives every plan's CURRENT policy credits to the
 * clients already on it (BillingService.applyPlanCredits). Needed once after plans got credits:
 * clients who bought before that have unlimited uploads (no total stored).
 * Without --apply it only lists what would change. What clients used is kept.
 */
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import '../modules/platform/models.js';
import { runAsPlatform } from '../core/context/requestContext.js';
import { Plan } from '../modules/platform/plans/plan.model.js';
import * as BillingService from '../modules/platform/billing/billing.service.js';

const apply = process.argv.includes('--apply');

const main = async () => {
  await connectDatabase();
  await runAsPlatform(async () => {
    for (const plan of await Plan.find().sort({ sortOrder: 1 }).lean()) {
      const r = await BillingService.applyPlanCredits(plan._id, { apply });
      console.log(`\n${plan.name} (${plan.code}): ${r.plan.policyCredits ?? 'unlimited'} credits per period, ${r.clients.length} client(s)`);
      for (const c of r.clients) console.log(`  ${c.name}: ${c.before ?? 'unlimited'} -> ${c.after ?? 'unlimited'} (used ${c.used})${c.before === c.after ? ' (no change)' : ''}`);
    }
  });
  console.log(apply ? '\n✅ Applied.' : '\nPreview only. Run with -- --apply to change the clients.');
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
