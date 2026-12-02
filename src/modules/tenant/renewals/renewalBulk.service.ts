/**
 * Work on many renewals at once (premium calendar), and renewal reminders.
 *
 * Every item goes through the same single-item service and its checks, and gets its own result: one
 * refused item never stops or undoes the others.
 *
 * Reminders are only sent when a person asks for them:
 *   email     queued through the email service (template renewal_reminder: no policy number or amount);
 *             one per renewal and India day, however often or by whomever it is asked for
 *   WhatsApp  opened by the person in their own WhatsApp; this only records that they did
 * Each reminder is a note on the customer, so it shows on the timeline. Only open renewals.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { indiaDay } from '../../../core/http/csv.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { parseMobile } from '../../../core/validation/contact.js';
import * as EmailService from '../../platform/email/email.service.js';
import { emailDate } from '../../platform/email/email.config.js';
import { Tenant } from '../../platform/tenants/tenant.model.js';
import * as PolicyService from '../policies/policy.service.js';
import { listTypes } from '../../platform/masters/masters.match.js';
import { findAccessiblePolicy } from '../policies/policyAccess.js';
import * as RenewalService from './renewal.service.js';
import { isMaturity, isOpen, shownStage } from './renewal.rules.js';
import { BulkStageInput, ReminderInput } from './renewal.validation.js';

export interface ItemResult {
  policyId: string;
  ok: boolean;
  message: string | null;
}

const each = async (ids: string[], run: (id: string, i: number) => Promise<string | null>) => {
  const results: ItemResult[] = [];
  for (const [i, policyId] of ids.entries()) {
    try {
      results.push({ policyId, ok: true, message: await run(policyId, i) });
    } catch (error) {
      // Only messages meant for people; anything else is a fault and is reported as one.
      if (!(error instanceof ApiError)) throw error;
      results.push({ policyId, ok: false, message: error.message });
    }
  }
  const done = results.filter((r) => r.ok).length;
  return { done, failed: results.length - done, results };
};

export const setStage = (input: BulkStageInput, actorId: Types.ObjectId) =>
  each(input.items.map((i) => i.policyId), async (id, i) => {
    await RenewalService.setStage(id, { cycleEnd: input.items[i].cycleEnd, stage: input.stage, ...(input.remark ? { remark: input.remark } : {}), ...(input.lostReason ? { lostReason: input.lostReason } : {}) }, actorId);
    return null;
  });

export const assignAgent = (policyIds: string[], agentId: string | null, actorId: Types.ObjectId) =>
  each(policyIds, async (id) => {
    await PolicyService.assignAgent(id, agentId, actorId);
    return null;
  });

export const remind = async (input: ReminderInput, actorId: Types.ObjectId) => {
  const { Customer, CustomerNote, RenewalRecord } = tenantModels();
  const tenantId = getTenantId()!;
  const [tenant, types] = await Promise.all([Tenant.findById(tenantId).select('name').lean(), listTypes(false)]);
  return each(input.items.map((i) => i.policyId), async (id, i) => {
    const policy = await findAccessiblePolicy(id, 'policyNumber customerId type insuranceTypeCode status startDate endDate');
    const cycle = policy.endDate.toISOString().slice(0, 10);
    if (cycle !== input.items[i].cycleEnd) throw ApiError.conflict("This policy's dates were changed. Reload and try again.", 'RENEWAL_CYCLE_CHANGED');
    if (!['Active', 'Expired'].includes(policy.status) || isMaturity(policy)) throw ApiError.badRequest('This policy has no renewal.', 'NOT_RENEWABLE');
    const record = await RenewalRecord.findOne({ policyId: policy._id, cycleEnd: policy.endDate }).select('stage').lean();
    const stage = shownStage(record, policy.endDate);
    if (!isOpen(stage)) throw ApiError.badRequest(`This renewal is already ${stage.toLowerCase()}.`, 'RENEWAL_CLOSED');
    const customer = await Customer.findById(policy.customerId).select('name email phone').lean();
    if (!customer) throw ApiError.notFound('Customer not found');
    const note = (type: 'Email' | 'WhatsApp', content: string) => CustomerNote.create({ customerId: customer._id, policyId: policy._id, type, content, createdBy: actorId, updatedBy: actorId });
    if (input.channel === 'whatsapp') {
      if (!parseMobile(customer.phone)?.digits) throw ApiError.badRequest(`${customer.name} has no usable mobile number.`, 'NO_MOBILE');
      await note('WhatsApp', `Renewal reminder opened in WhatsApp for the renewal of ${emailDate(policy.endDate)}.`);
      return null;
    }
    if (!customer.email) throw ApiError.badRequest(`${customer.name} has no email address.`, 'NO_EMAIL');
    const code = policy.insuranceTypeCode ?? policy.type;
    const sent = await EmailService.send({
      template: 'renewal_reminder',
      to: customer.email,
      data: { language: input.language, name: customer.name, agencyName: tenant?.name ?? 'Your insurance agency', insuranceType: types.find((t) => t.code === code)?.name ?? policy.type, dueOn: emailDate(policy.endDate) },
      related: { type: 'RenewalReminder', id: policy._id.toString() },
      tenantId,
      dedupeKey: `renewal_reminder:${tenantId}:${policy._id}:${cycle}:${indiaDay(new Date())}`,
    });
    if (sent.outcome === 'DUPLICATE') throw ApiError.conflict('A reminder was already sent today.', 'ALREADY_REMINDED');
    if (sent.outcome === 'NOT_CONFIGURED') throw ApiError.serviceUnavailable('Email is not set up on this server.', 'EMAIL_NOT_CONFIGURED');
    if (!sent.accepted) throw ApiError.badRequest(`The email to ${customer.name} could not be sent. Check the address.`, 'EMAIL_FAILED');
    await note('Email', `Renewal reminder emailed for the renewal of ${emailDate(policy.endDate)}.`);
    return null;
  });
};
