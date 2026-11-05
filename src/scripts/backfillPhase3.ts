/**
 * `npm run phase3:backfill [-- --apply] [--link-policies] [--confirm-production]`
 *
 * Prepares existing data for Phase 3 (Company Master, Insurance Type Master, customer matching).
 * Without --apply it only PRINTS what it would change per client (dry run). Everything it writes is
 * additive; nothing is deleted or merged, and policy / customer details are never rewritten:
 *   - adds the built-in insurer groups, legal insurers and insurance types that are missing
 *   - policies: insuranceTypeCode where missing (Health -> Health, Other + "Personal Accident" -> PersonalAccident, ...)
 *   - customers: the derived mobile keys (phoneDigits / phoneLast4 / phoneMasked) where missing
 *   - family groups: their matching keys; family names become unique per owner (old index dropped)
 *   - the company's insurance companies: linked to a legal insurer when the name is EXACTLY a
 *     catalogue name or alias (never a guess)
 *   - with --link-policies: policies saved with an insurer NAME only get the matching entry of the
 *     company's list (added if missing, linked when exact); the printed name stays on the policy
 * The app does the same lazily on first use (once per company per server run); this script lets
 * you do it in one go and see the counts first. Production also needs --confirm-production.
 */
import { Types } from 'mongoose';
import { env } from '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { runAsPlatform, runWithContext } from '../core/context/requestContext.js';
import '../modules/platform/models.js';
import { Tenant, ITenant } from '../modules/platform/tenants/tenant.model.js';
import { tenantConnections } from '../core/db/tenantConnections.js';
import { legacyModels, TenantModels } from '../core/db/tenantModels.js';
import { ensureMasters } from '../modules/platform/masters/masters.seed.js';
import { matchInsurer } from '../modules/platform/masters/masters.match.js';
import { ensurePolicyTypeCodes } from '../modules/tenant/policies/policyTypes.js';
import { ensureKeys } from '../modules/tenant/familyGroups/familyMatch.service.js';
import * as Insurers from '../modules/tenant/insurers/insurer.service.js';
import { ensureCompany } from '../modules/tenant/insurers/insurer.lookup.js';
import { flag } from './cliArgs.js';

const missing = (field: string) => ({ $or: [{ [field]: null }, { [field]: { $exists: false } }] }) as Record<string, unknown>;

const modelsOf = async (tenant: ITenant): Promise<TenantModels | null> => {
  const status = tenant.infra?.status ?? 'LEGACY_SHARED';
  if (status === 'READY') return tenantConnections.getTenantModels(tenant);
  if (status === 'LEGACY_SHARED') return legacyModels();
  return null;
};

const main = async () => {
  const apply = flag('apply');
  const linkPolicies = flag('link-policies');
  if (apply && env.APP_ENV === 'production' && !flag('confirm-production')) throw new Error('Production needs --confirm-production.');
  await connectDatabase();
  await runAsPlatform(async () => {
    if (apply) await ensureMasters();
    const tenants = (await Tenant.find({}).lean()) as ITenant[];
    console.log(`${tenants.length} client(s). ${apply ? 'Applying.' : 'DRY RUN (add --apply to write).'}`);
    for (const tenant of tenants) {
      const models = await modelsOf(tenant).catch(() => null);
      if (!models) {
        console.log(`  ${tenant._id}  ${tenant.name}: skipped (workspace not ready)`);
        continue;
      }
      await runWithContext({ tenantId: tenant._id, models, permissions: [] }, async () => {
        const { Policy, Customer, FamilyGroup, InsuranceCompany } = models;
        const [types, phones, families, unlinked, nameOnly] = await Promise.all([
          Policy.countDocuments(missing('insuranceTypeCode')),
          Customer.countDocuments({ phoneLast4: { $exists: false } }),
          FamilyGroup.countDocuments({ phoneKeys: { $exists: false } }),
          InsuranceCompany.find(missing('catalogInsurerId')).select('name').lean(),
          Policy.countDocuments({ ...missing('insuranceCompanyId'), insurer: { $type: 'string', $ne: '' } }),
        ]);
        let exact = 0;
        for (const c of unlinked) if ((await matchInsurer(c.name)).insurer) exact += 1;
        console.log(`  ${tenant._id}  ${tenant.name}: ${types} polic(ies) without a type code, ${phones} customer(s) without mobile keys, ${families} famil(ies) without keys, ${exact}/${unlinked.length} unlinked insurer entr(ies) with an exact catalogue name, ${nameOnly} polic(ies) with an insurer name only${linkPolicies ? '' : ' (use --link-policies)'}`);
        if (!apply) return;
        await ensurePolicyTypeCodes();
        await ensureKeys();
        const indexes = (await FamilyGroup.collection.indexes().catch(() => [])) as { name?: string }[];
        if (indexes.some((i) => i.name === 'tenantId_1_nameKey_1')) await FamilyGroup.collection.dropIndex('tenantId_1_nameKey_1').catch(() => undefined);
        await FamilyGroup.createIndexes().catch(() => undefined);
        await Insurers.list({ includeInactive: true });
        if (linkPolicies && nameOnly && tenant.ownerUserId) {
          const rows = await Policy.find({ ...missing('insuranceCompanyId'), insurer: { $type: 'string', $ne: '' } }).select('insurer').lean();
          let linked = 0;
          for (const p of rows) {
            const company = await ensureCompany(p.insurer, new Types.ObjectId(tenant.ownerUserId));
            linked += (await Policy.updateOne({ _id: p._id, ...missing('insuranceCompanyId') }, { $set: { insuranceCompanyId: company._id } })).modifiedCount;
          }
          console.log(`      linked ${linked} polic(ies) to the company's insurer list`);
        }
      });
    }
  });
};

main()
  .then(async () => {
    await disconnectDatabase();
    process.exit(0);
  })
  .catch(async (error) => {
    console.error(error);
    await disconnectDatabase().catch(() => undefined);
    process.exit(1);
  });
