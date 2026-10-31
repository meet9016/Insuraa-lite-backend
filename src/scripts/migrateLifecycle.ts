/**
 * `npm run tenants:migrate-lifecycle [-- --apply] [--confirm-production]`
 *
 * Stores the lifecycle (tenant.lifecycle) and allowances (tenant.entitlements) for clients created
 * before they existed. Without --apply it only PRINTS what it would store (dry run). With --apply it
 * writes each client once (only if it still has no lifecycle). It never removes the old fields
 * (status, trial) and never touches client data. Production additionally needs --confirm-production.
 *
 * Derivation (tenantLifecycle.service.ts lifecycleOf): running trial -> ACTIVE_TRIAL/TRIAL_EXPIRING,
 * ended trial -> TRIAL_EXPIRED (retention from the trial end), paid -> ACTIVE_PAID,
 * suspended/cancelled -> SUSPENDED, still provisioning -> PROVISIONING(_FAILED).
 * Trial allowances: policies already created count as used (deleted ones can't be counted).
 *
 * Also stores allowances for clients that already have a lifecycle but no allowances (or source
 * 'none') while on a trial or a paid plan: their lifecycle was stored by a state change before
 * this script ran. Without stored allowances a trial client can't create policies
 * (ENTITLEMENTS_NOT_SET); a paid client works without a limit (as stored here).
 */
import { env } from '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { runAsPlatform, runWithContext } from '../core/context/requestContext.js';
import '../modules/platform/models.js';
import { Tenant, ITenant, TenantEntitlements } from '../modules/platform/tenants/tenant.model.js';
import { lifecycleOf } from '../modules/platform/tenants/tenantLifecycle.service.js';
import { tenantConnections } from '../core/db/tenantConnections.js';
import { legacyModels } from '../core/db/tenantModels.js';

const flag = (name: string) => process.argv.includes(`--${name}`);

/** Policies the client already has (null when its data can't be read right now). */
const policyCount = async (tenant: ITenant): Promise<number | null> => {
  try {
    const status = tenant.infra?.status ?? 'LEGACY_SHARED';
    if (status !== 'READY' && status !== 'LEGACY_SHARED') return 0;
    const models = status === 'READY' ? await tenantConnections.getTenantModels(tenant) : legacyModels();
    return await runWithContext({ tenantId: tenant._id }, async () => await models.Policy.countDocuments({}));
  } catch {
    return null;
  }
};

const TRIAL_LIKE = ['ACTIVE_TRIAL', 'TRIAL_EXPIRING', 'TRIAL_EXPIRED', 'CLEANUP_ELIGIBLE'];

/** The allowances a client in `state` gets (same rule for both passes). */
const entitlementsFor = (state: string, used: number | null): TenantEntitlements =>
  state === 'ACTIVE_PAID'
    ? { source: 'subscription', policies: { assigned: null, used: used ?? 0 }, aiCredits: { assigned: null, used: 0 }, assignedAt: new Date() }
    : TRIAL_LIKE.includes(state)
      ? { source: 'trial', policies: { assigned: env.TRIAL_POLICY_QUOTA, used: used ?? 0 }, aiCredits: { assigned: env.TRIAL_AI_CREDITS, used: 0 }, assignedAt: new Date() }
      : { source: 'none', policies: { assigned: 0, used: 0 }, aiCredits: { assigned: 0, used: 0 }, assignedAt: null };

const main = async () => {
  const apply = flag('apply');
  if (apply && env.APP_ENV === 'production' && !flag('confirm-production')) throw new Error('Production needs --confirm-production.');
  await connectDatabase();
  await runAsPlatform(async () => {
    const pending = (await Tenant.collection.find({ 'lifecycle.state': { $exists: false } }).toArray()) as unknown as ITenant[];
    console.log(`${pending.length} client(s) without a stored lifecycle. ${apply ? 'Applying.' : 'DRY RUN (add --apply to write).'}`);
    let written = 0;
    for (const raw of pending) {
      const lc = lifecycleOf(raw);
      const trialLike = TRIAL_LIKE.includes(lc.state);
      const used = trialLike ? await policyCount(raw) : 0;
      const entitlements = entitlementsFor(lc.state, used);
      const keepStored = Boolean(raw.entitlements?.source && raw.entitlements.source !== 'none');
      const end = (d?: Date | null) => (d ? d.toISOString().slice(0, 10) : '-');
      console.log(`  ${raw._id}  ${lc.state.padEnd(20)} trial ${end(lc.trialStartedAt)} -> ${end(lc.trialEndsAt)}  retention ${end(lc.retentionEndsAt)}  policies used ${used ?? 'unknown'}`);
      if (!apply) continue;
      const now = new Date();
      const result = await Tenant.updateOne(
        { _id: raw._id, 'lifecycle.state': { $exists: false } },
        {
          $set: {
            lifecycle: { ...lc, stateChangedAt: now, history: [{ from: null, to: lc.state, at: now, actor: { kind: 'system', id: 'migrate-lifecycle' }, reason: 'Stored from the previous status fields' }] },
            ...(keepStored ? {} : { entitlements }),
          },
        },
        { strict: false }
      );
      written += result.modifiedCount;
    }
    if (apply) console.log(`Stored the lifecycle for ${written} client(s). Old fields were left in place.`);

    // Pass 2: a lifecycle is stored but allowances are not (trial or paid clients only).
    const noAllowances = (await Tenant.collection
      .find({ 'lifecycle.state': { $in: [...TRIAL_LIKE, 'ACTIVE_PAID'] }, $or: [{ 'entitlements.source': { $exists: false } }, { 'entitlements.source': 'none' }] })
      .toArray()) as unknown as ITenant[];
    console.log(`${noAllowances.length} client(s) with a lifecycle but no allowances.`);
    let allowancesWritten = 0;
    for (const raw of noAllowances) {
      const state = raw.lifecycle.state;
      const used = TRIAL_LIKE.includes(state) ? await policyCount(raw) : 0;
      const entitlements = entitlementsFor(state, used);
      console.log(`  ${raw._id}  ${state.padEnd(20)} -> ${entitlements.source}, policies ${entitlements.policies.assigned ?? 'unlimited'} (used ${used ?? 'unknown'})`);
      if (!apply) continue;
      const result = await Tenant.updateOne(
        { _id: raw._id, 'lifecycle.state': state, $or: [{ 'entitlements.source': { $exists: false } }, { 'entitlements.source': 'none' }] },
        { $set: { entitlements } },
        { strict: false }
      );
      allowancesWritten += result.modifiedCount;
    }
    if (apply) console.log(`Stored allowances for ${allowancesWritten} client(s).`);
  });
  await tenantConnections.closeAll();
};

main()
  .catch((error) => {
    console.error(`Lifecycle migration failed: ${(error as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
