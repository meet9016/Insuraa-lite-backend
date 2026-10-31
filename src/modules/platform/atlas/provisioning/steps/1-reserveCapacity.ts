/**
 * Step 1 — RESERVE_CAPACITY
 * Takes one project slot in THE configured organization (ATLAS_ORG_ID), never another one.
 * Organization full -> NO_CAPACITY: the job waits (WAITING_CAPACITY) and Super Admins are emailed.
 * There is never a paid fallback.
 */
import { AtlasOrganization } from '../../atlasOrganization.model.js';
import { requireConfiguredOrganization, requireOrganizationIsConfigured } from '../../atlasClientFactory.js';
import { ProvisioningError } from '../errors.js';
import { DONE, JobDoc, StepResult } from '../helpers.js';

export async function reserveCapacity(job: JobDoc): Promise<StepResult> {
  // Already reserved by an earlier attempt (and not given back): check it is still the configured organization.
  if (job.organizationId && !job.slotReleasedAt) {
    await requireOrganizationIsConfigured(job.organizationId);
    return DONE;
  }
  const configured = await requireConfiguredOrganization();
  // Atomic: +1 only while the organization is ACTIVE and below its soft limit.
  const org = await AtlasOrganization.findOneAndUpdate(
    { _id: configured._id, status: 'ACTIVE', $expr: { $lt: ['$projectCount', '$projectSoftLimit'] } },
    { $inc: { projectCount: 1 } },
    { returnDocument: 'after' }
  ).lean();
  if (!org) throw new ProvisioningError('NO_CAPACITY', false, true);
  if (org.projectCount >= org.projectSoftLimit) await AtlasOrganization.updateOne({ _id: org._id, status: 'ACTIVE' }, { $set: { status: 'FULL' } });
  job.organizationId = org._id;
  job.slotReleasedAt = null;
  await job.save(); // recorded before anything else can fail
  return DONE;
}
