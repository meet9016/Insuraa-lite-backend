/**
 * Zero-touch save of a policy read from a PDF (POST /api/v1/app/policy-extractions/:id/save):
 * ONE request that turns a completed reading into a policy with its people, in this order:
 *
 *   1. Customer (the proposer / policyholder): the existing customer with the same PAN, else the one
 *      clear match the reading found (same full mobile or email, or same name with a matching masked
 *      mobile: prefill.ts autoCustomerId), else a NEW customer created from the PDF (name, mobile as
 *      printed, email, PAN, address with its pincode, date of birth, gender). A matched customer only
 *      gets what is MISSING on file (PAN, email, address, date of birth, gender, a full mobile in place
 *      of a masked one that ends the same); nothing already recorded is overwritten.
 *      An agent only ever uses customers they can see; otherwise their own customer is created.
 *   2. Policy: PolicyService.create (the same rules, quota, PDF attachment and one-policy-per-reading
 *      lock as any save). If it fails, a customer created in step 1 is deleted again.
 *   3. Family tree: the household the customer already belongs to, else a High-confidence household
 *      suggestion (familyMatch.service.ts), else a NEW family "<Surname> Family" with the policyholder
 *      as Self. Insured persons and a family nominee are added as members (relationship as printed,
 *      e.g. Spouse / Son; linked to an existing customer when exactly one has that name), without
 *      duplicates, and the policy is linked to the family. Needs familyGroups.manage; skipped otherwise.
 *   4. Agent: a policy an agent uploads is already theirs; otherwise the agent the printed agent code /
 *      mobile clearly points to (agent.match.ts) is assigned, for users who may assign agents.
 * Steps 3 and 4 never undo the saved policy: a problem there is reported in `warnings`.
 *
 * Parallel uploads of one household: saves run one at a time per company (in this process), so two
 * PDFs of the same family can't create the customer or the family twice. A reading already saved
 * returns that policy (a retry never creates a second one).
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext, getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { mobileKeys, normalizeName, parseEmail, parseMobile, parsePan, pincodeOf, sameName, surnameOf } from '../../../core/validation/contact.js';
import * as ExtractionService from '../../platform/extractions/extraction.service.js';
import * as PolicyService from '../policies/policy.service.js';
import * as CustomerService from '../customers/customer.service.js';
import * as FamilyGroupService from '../familyGroups/familyGroup.service.js';
import * as TenantService from '../../platform/tenants/tenant.service.js';
import { accessibleCustomerIds, familyScope } from '../customers/customerAccess.js';
import { currentAgentId } from '../policies/policyAccess.js';
import { toRelationship } from '../familyGroups/familyMatch.service.js';
import { MemberInput } from '../familyGroups/familyGroup.validation.js';
import { CreatePolicyInput } from '../policies/policy.validation.js';
import { ICustomer } from '../customers/customer.model.js';
import { CreateCustomerInput } from '../customers/customer.validation.js';
import { buildPolicyPrefill, PolicyPrefill } from './prefill.js';

export type AutoSaveBody = { policy: Omit<CreatePolicyInput, 'customerId' | 'extractionJobId'>; customerId?: string; family: 'auto' | 'none' };

export interface SetupSummary {
  customer: { id: string; name: string; action: 'created' | 'matched' | 'chosen'; matchedBy: string | null; filled: string[] };
  family: { id: string; name: string; action: 'created' | 'joined'; membersAdded: string[] } | null;
  agent: { id: string; name: string } | null;
  warnings: string[];
}

/* ---------------- one save at a time per company ---------------- */

const queues = new Map<string, Promise<unknown>>();
const oneAtATime = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => queues.get(key) === tail && queues.delete(key));
  return run;
};

/* ---------------- the people printed in the PDF ---------------- */

const GENDER: Record<string, 'Male' | 'Female' | 'Other'> = { male: 'Male', m: 'Male', female: 'Female', f: 'Female', other: 'Other' };
const genderOf = (v: unknown) => (typeof v === 'string' ? (GENDER[v.trim().toLowerCase()] ?? null) : null);
const pastDay = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && v <= new Date().toISOString().slice(0, 10) ? v : null);
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** "MR. RAJESH KAPADIA" -> "Rajesh Kapadia" (titles dropped, words capitalised). */
const displayName = (name: string) => {
  const words = name.replace(/^(mr|mrs|ms|miss|dr|shri|smt|master|kumari)\.?\s+/i, '').trim().split(/\s+/);
  const allCaps = name === name.toUpperCase();
  return words.map((w) => (allCaps || w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w)).join(' ');
};

const holderOf = (data: Record<string, unknown>) => {
  const address = str(data.customer_address);
  return {
    name: str(data.customer_name) ? displayName(str(data.customer_name)!) : null,
    mobile: str(data.customer_mobile),
    email: parseEmail(str(data.customer_email))?.email ?? null,
    pan: parsePan(str(data.customer_pan)),
    address,
    pincode: pincodeOf(address),
    dateOfBirth: pastDay(data.policyholder_date_of_birth),
    gender: genderOf(data.policyholder_gender),
  };
};
type Holder = ReturnType<typeof holderOf>;

/* ---------------- 1. customer ---------------- */

const visibleTo = async () => {
  const ids = await accessibleCustomerIds();
  return (id: Types.ObjectId) => !ids || ids.some((x) => x.equals(id));
};

/** Fills what is missing on file from the PDF; never overwrites. Returns what was filled. */
const enrich = async (c: ICustomer, h: Holder): Promise<string[]> => {
  const { Customer } = tenantModels();
  const set: Record<string, unknown> = {};
  const filled: string[] = [];
  if (h.pan && !c.pan && !(await Customer.exists({ pan: h.pan, _id: { $ne: c._id } }))) (set.pan = h.pan), filled.push('PAN');
  if (h.email && !c.email && !(await Customer.exists({ email: h.email, _id: { $ne: c._id } }))) (set.email = h.email), filled.push('email');
  if (h.address && !c.address?.street) (set.address = { ...(c.address ?? {}), street: h.address, ...(h.pincode && !c.address?.zipCode ? { zipCode: h.pincode } : {}) }), filled.push('address');
  if (h.dateOfBirth && !c.dateOfBirth) (set.dateOfBirth = new Date(h.dateOfBirth)), filled.push('date of birth');
  if (h.gender && !c.gender) (set.gender = h.gender), filled.push('gender');
  // A full printed mobile completes a masked one on file that ends the same way.
  const onFile = parseMobile(c.phone);
  const printed = parseMobile(h.mobile);
  if (onFile?.masked && printed?.digits && onFile.last4 && printed.digits.endsWith(onFile.last4)) (set.phone = printed.digits), Object.assign(set, mobileKeys(printed.digits)), filled.push('mobile');
  if (filled.length) await Customer.updateOne({ _id: c._id }, { $set: set }, { runValidators: true });
  return filled;
};

const createCustomer = async (h: Holder, actorId: Types.ObjectId): Promise<ICustomer> => {
  if (!h.name || h.name.length < 2) throw new ApiError(422, 'The policyholder’s name could not be read from the PDF.', { issues: ['Enter the policyholder’s name.'] }, 'NEEDS_REVIEW');
  if (!h.mobile || h.mobile.replace(/\D/g, '').length < 4) throw new ApiError(422, 'The PDF shows no mobile number for the policyholder.', { issues: ['Enter the policyholder’s mobile number.'] }, 'NEEDS_REVIEW');
  const parsed = parseMobile(h.mobile);
  const input: CreateCustomerInput = {
    name: h.name,
    phone: parsed?.digits ?? h.mobile,
    status: 'Active',
    email: h.email ?? undefined,
    pan: h.pan ?? undefined,
    ...(h.dateOfBirth ? { dateOfBirth: h.dateOfBirth } : {}),
    ...(h.gender ? { gender: h.gender } : {}),
    ...(h.address ? { address: { street: h.address, ...(h.pincode ? { zipCode: h.pincode } : {}) } } : {}),
  };
  try {
    return await CustomerService.create(input, actorId);
  } catch (error) {
    // Someone this member can't see already has this email / PAN: create without it, never fail.
    if ((error as ApiError).statusCode === 409) {
      return CustomerService.create({ ...input, email: undefined, pan: undefined }, actorId);
    }
    throw error;
  }
};

const resolveCustomer = async (h: Holder, prefill: PolicyPrefill, chosenId: string | undefined, actorId: Types.ObjectId) => {
  const { Customer } = tenantModels();
  const canSee = await visibleTo();
  if (chosenId) {
    const c = (await Customer.findById(chosenId).lean()) as ICustomer | null;
    if (!c || !canSee(c._id)) throw ApiError.badRequest('Customer not found in this organization.', 'CUSTOMER_NOT_FOUND');
    return { customer: c, action: 'chosen' as const, matchedBy: null, filled: await enrich(c, h), created: false };
  }
  let match: ICustomer | null = null;
  let matchedBy: string | null = null;
  if (h.pan) {
    const byPan = (await Customer.find({ pan: h.pan }).limit(2).lean()) as ICustomer[];
    if (byPan.length === 1 && canSee(byPan[0]._id)) (match = byPan[0]), (matchedBy = 'PAN');
  }
  if (!match && prefill.matches.autoCustomerId) {
    const c = (await Customer.findById(prefill.matches.autoCustomerId).lean()) as ICustomer | null;
    if (c && canSee(c._id)) {
      match = c;
      matchedBy = prefill.matches.customers.find((x) => x.id === c._id.toString())?.reasons.map((r) => r.replace('same ', '')).join(' and ') ?? 'details';
    }
  }
  if (match) return { customer: match, action: 'matched' as const, matchedBy, filled: await enrich(match, h), created: false };
  const created = await createCustomer(h, actorId);
  return { customer: created, action: 'created' as const, matchedBy: null, filled: [], created: true };
};

/* ---------------- 3. family tree ---------------- */

type Person = { name: string; relationship: string | null; gender: 'Male' | 'Female' | 'Other' | null; dateOfBirth: string | null; customerId?: string | null };

/** The household members the PDF names: insured persons, and a nominee who is family. */
const peopleOf = (data: Record<string, unknown>, holderName: string, prefill: PolicyPrefill): Person[] => {
  const out: Person[] = [];
  const seen = new Set([normalizeName(holderName)]);
  const insured = Array.isArray(data.insured_persons) ? (data.insured_persons as Record<string, unknown>[]) : [];
  const nominee = str(data.nominee_name);
  const candidates: Person[] = [
    ...insured.map((p) => ({ name: str(p.name) ?? '', relationship: str(p.relationship), gender: genderOf(p.gender), dateOfBirth: pastDay(p.date_of_birth) })),
    ...(nominee && toRelationship(str(data.nominee_relationship)) !== 'Other' ? [{ name: nominee, relationship: str(data.nominee_relationship), gender: null, dateOfBirth: null }] : []),
  ];
  for (const p of candidates) {
    if (p.name.length < 2 || toRelationship(p.relationship) === 'Self' || sameName(p.name, holderName)) continue;
    const key = normalizeName(p.name);
    if (!key || seen.has(key) || [...seen].some((s) => sameName(s, p.name))) continue;
    seen.add(key);
    const known = prefill.matches.insuredCustomers.find((i) => sameName(i.insuredName, p.name));
    out.push({ ...p, name: displayName(p.name), customerId: known?.customers.length === 1 ? known.customers[0].id : null });
  }
  return out;
};

const familyName = (holderName: string) => {
  const surname = surnameOf(holderName);
  return surname ? `${surname.charAt(0).toUpperCase()}${surname.slice(1)} Family` : `${holderName} Family`;
};

const setupFamily = async (input: { customer: ICustomer; holder: Holder; data: Record<string, unknown>; prefill: PolicyPrefill; policyId: string; actorId: Types.ObjectId }) => {
  const { customer, holder, data, prefill, policyId, actorId } = input;
  const { FamilyGroup } = tenantModels();
  const holderName = customer.name;
  const people = peopleOf(data, holderName, prefill);
  const self: MemberInput = {
    name: holderName,
    relationship: 'Self',
    gender: customer.gender ?? holder.gender ?? null,
    dateOfBirth: customer.dateOfBirth ? new Date(customer.dateOfBirth).toISOString().slice(0, 10) : holder.dateOfBirth,
    mobile: parseMobile(customer.phone)?.digits ?? null,
    email: customer.email ?? null,
    customerId: customer._id.toString(),
  };
  const member = (p: Person, relationship: MemberInput['relationship'], note?: string): MemberInput => ({
    name: p.name,
    relationship,
    gender: p.gender,
    dateOfBirth: p.dateOfBirth,
    customerId: p.customerId ?? null,
    ...(note ? { notes: note } : {}),
  });

  // An existing household: the customer's own, else a High-confidence suggestion.
  let group = await FamilyGroup.findOne({ ...familyScope(), 'members.customerId': customer._id }).lean();
  if (!group) {
    const sure = prefill.matches.familyGroups.filter((g) => g.confidence === 'High');
    if (sure.length === 1) group = await FamilyGroup.findOne({ ...familyScope(), _id: new Types.ObjectId(sure[0].groupId) }).lean();
  }

  if (group) {
    const added: string[] = [];
    const inGroup = (name: string, customerId?: string | null) => group!.members.some((m) => (customerId && m.customerId?.toString() === customerId) || sameName(m.name, name));
    const holderMember = group.members.find((m) => m.customerId?.equals(customer._id) || sameName(m.name, holderName));
    // Relationships on the policy are to the policyholder: kept only when the policyholder is the household's Self.
    const holderIsSelf = holderMember?.relationship === 'Self' || (!holderMember && !group.members.some((m) => m.relationship === 'Self'));
    if (!holderMember && group.members.length < 50) {
      await FamilyGroupService.addMember(group._id.toString(), holderIsSelf ? self : { ...self, relationship: 'Other', notes: `Policyholder of ${input.data.policy_number ?? 'a policy'}` }, actorId);
      added.push(holderName);
    } else if (holderMember && !holderMember.customerId) {
      await FamilyGroupService.updateMember(group._id.toString(), holderMember._id.toString(), { ...self, relationship: holderMember.relationship }, actorId);
    }
    for (const p of people) {
      if (inGroup(p.name, p.customerId) || group.members.length + added.length >= 50) continue;
      const rel = toRelationship(p.relationship);
      await FamilyGroupService.addMember(group._id.toString(), holderIsSelf ? member(p, rel === 'Self' ? 'Other' : rel) : member(p, 'Other', p.relationship ? `${p.relationship} of ${holderName}` : undefined), actorId).then(
        () => added.push(p.name),
        () => undefined
      );
    }
    await FamilyGroupService.assignPolicy(group._id.toString(), policyId, actorId);
    return { id: group._id.toString(), name: group.name, action: 'joined' as const, membersAdded: added };
  }

  // A new household.
  const members = [self, ...people.slice(0, 49).map((p) => member(p, toRelationship(p.relationship)))];
  const base = familyName(holderName);
  for (let n = 1; n <= 5; n++) {
    const name = n === 1 ? base : `${base} (${n})`;
    try {
      const created = await FamilyGroupService.create(
        {
          name,
          members,
          primaryMemberIndex: 0,
          policyIds: [policyId],
          ...(self.mobile ? { primaryContactMobile: self.mobile } : {}),
          ...(customer.email ? { email: customer.email } : {}),
          ...(holder.address ? { address: holder.address.slice(0, 300) } : {}),
        },
        actorId
      );
      return { id: String(created._id), name, action: 'created' as const, membersAdded: members.map((m) => m.name) };
    } catch (error) {
      if ((error as ApiError).code !== 'DUPLICATE' || n === 5) throw error;
    }
  }
  return null;
};

/* ---------------- the save ---------------- */

export const saveFromExtraction = async (jobId: string, body: AutoSaveBody, userId: Types.ObjectId) => {
  const tenantId = getTenantId();
  if (!tenantId) throw ApiError.forbidden('No workspace selected.', 'NO_TENANT');
  return oneAtATime(tenantId.toString(), async () => {
    const job = await ExtractionService.get(jobId, tenantId, userId);
    if (job.savedPolicyId) return { policy: await PolicyService.getById(job.savedPolicyId.toString()), setup: null, alreadySaved: true };
    if (job.status !== 'COMPLETED' || !job.result) throw ApiError.conflict('This PDF has not been read successfully.', 'EXTRACTION_NOT_COMPLETED');
    const prefill = await buildPolicyPrefill(job);
    if (!prefill) throw ApiError.conflict('This PDF has not been read successfully.', 'EXTRACTION_NOT_COMPLETED');
    const data = job.result.ai_data;
    const holder = holderOf(data);
    const warnings: string[] = [];

    // 1. Customer.
    const who = await resolveCustomer(holder, prefill, body.customerId, userId);

    // 2. Policy (a customer created for it is removed again if the policy can't be saved).
    let policy: Awaited<ReturnType<typeof PolicyService.create>>;
    try {
      policy = await PolicyService.create({ ...body.policy, customerId: who.customer._id.toString(), extractionJobId: jobId } as CreatePolicyInput, userId);
    } catch (error) {
      if (who.created) {
        await tenantModels().Customer.deleteOne({ _id: who.customer._id });
        await TenantService.releaseQuota(tenantId, 'customers').catch(() => undefined);
      }
      throw error;
    }
    const policyId = String((policy as { _id: unknown })._id);

    // 3. Family tree.
    const permissions = getContext()?.permissions ?? [];
    let family: SetupSummary['family'] = null;
    if (body.family === 'auto' && permissions.includes('familyGroups.manage')) {
      try {
        family = await setupFamily({ customer: (await tenantModels().Customer.findById(who.customer._id).lean()) as ICustomer, holder, data, prefill, policyId, actorId: userId });
      } catch (error) {
        warnings.push(`The family could not be set up automatically: ${(error as Error).message} Link it from the policy page.`);
      }
    }

    // 4. Agent (an agent's own upload is already theirs).
    let agent: SetupSummary['agent'] = null;
    const agentId = typeof prefill.prefill.agentId === 'string' ? prefill.prefill.agentId : '';
    if (!currentAgentId() && agentId && permissions.includes('policies.assign')) {
      try {
        await PolicyService.assignAgent(policyId, agentId, userId);
        agent = { id: agentId, name: prefill.matches.agent?.candidates.find((c) => c.id === agentId)?.name ?? 'Agent' };
      } catch (error) {
        warnings.push(`The printed agent could not be assigned: ${(error as Error).message}`);
      }
    }

    const setup: SetupSummary = {
      customer: { id: who.customer._id.toString(), name: who.customer.name, action: who.action, matchedBy: who.matchedBy, filled: who.filled },
      family,
      agent,
      warnings,
    };
    return { policy: await PolicyService.getById(policyId), setup, alreadySaved: false };
  });
};
