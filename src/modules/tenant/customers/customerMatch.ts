/**
 * Possible duplicate customers (suggestions only: nothing is merged without confirmation).
 *
 * Signals (core/validation/contact.ts normalises mobiles, emails and names):
 *   strong      the same name with the same full mobile, email or date of birth
 *   supporting  the same email with another name; the same name with a masked mobile whose visible
 *               digits fit the other's number
 *   weak        the same name only, or the same mobile with another name (family members often
 *               share one number) — shown as Low, never acted on
 * Confidence: High = a strong signal; Medium = supporting; Low = name only.
 * Searches only the customers the member may see (customerAccess.ts).
 */
import { Types } from 'mongoose';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { maskedFits, normalizeName, parseEmail, parseMobile, sameName } from '../../../core/validation/contact.js';
import { customerScope, familyScope } from './customerAccess.js';
import { agentRefs } from '../agents/agent.directory.js';
import { policyScope } from '../policies/policyAccess.js';

export type DupConfidence = 'High' | 'Medium' | 'Low';
export interface DuplicateCandidate {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  confidence: DupConfidence;
  reasons: string[];
  /** What tells people with the same name apart. */
  code: string | null;
  group: { _id: string; name: string; code: string | null } | null;
  agent: string | null;
  policies: string[];
}
export interface PersonLike {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  dateOfBirth?: Date | string | null;
}

const RANK: Record<DupConfidence, number> = { High: 3, Medium: 2, Low: 1 };
const day = (d?: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/** Existing customers that may be this person (excludeId: the customer itself). */
export const findDuplicates = async (p: PersonLike, excludeId?: Types.ObjectId | null): Promise<DuplicateCandidate[]> => {
  const { Customer } = tenantModels();
  const mobile = parseMobile(p.phone);
  const email = parseEmail(p.email);
  const name = normalizeName(p.name);
  const or: Record<string, unknown>[] = [];
  if (mobile?.digits) or.push({ phoneDigits: mobile.digits });
  if (mobile?.masked && mobile.last4) or.push({ phoneLast4: mobile.last4, phoneMasked: false });
  if (email?.email) or.push({ email: email.email });
  // At most 6 words: each adds a ".*" to the pattern, and many of them make the regex slow (ReDoS).
  const words = name.split(' ').filter(Boolean).slice(0, 6);
  if (words.length) or.push({ name: { $regex: words.map((w) => escapeRegex(w)).join('.*'), $options: 'i' } });
  if (!or.length) return [];
  const scope = await customerScope();
  const rows = await Customer.find({ $and: [{ $or: or }, scope, ...(excludeId ? [{ _id: { $ne: excludeId } }] : [])] }).select('name code phone phoneDigits email dateOfBirth ownerAgentId').limit(40).lean();
  const out: DuplicateCandidate[] = [];
  for (const c of rows) {
    const reasons: string[] = [];
    let level: DupConfidence | null = null;
    const bump = (l: DupConfidence, why: string) => {
      reasons.push(why);
      if (!level || RANK[l] > RANK[level]) level = l;
    };
    const named = sameName(c.name, p.name);
    const samePhone = !!mobile?.digits && c.phoneDigits === mobile.digits;
    const sameEmail = !!email?.email && !!c.email && c.email.toLowerCase() === email.email;
    if (samePhone) bump(named ? 'High' : 'Low', named ? 'Same name and mobile number.' : 'Same mobile number, different name (family members often share a number).');
    if (sameEmail) bump(named ? 'High' : 'Medium', named ? 'Same name and email address.' : 'Same email address, different name.');
    if (named && p.dateOfBirth && c.dateOfBirth && day(p.dateOfBirth) === day(c.dateOfBirth)) bump('High', 'Same name and date of birth.');
    if (named && mobile?.masked && c.phoneDigits && maskedFits(mobile, c.phoneDigits)) bump('Medium', `Same name, and the masked mobile ${mobile.raw} fits their number.`);
    if (named && !reasons.length) bump('Low', 'Same name only. Check before merging.');
    if (level) out.push({ id: c._id.toString(), name: c.name, phone: c.phone, email: c.email ?? null, confidence: level, reasons, code: c.code ?? null, group: null, agent: c.ownerAgentId?.toString() ?? null, policies: [] });
  }
  const top = out.sort((a, b) => RANK[b.confidence] - RANK[a.confidence]).slice(0, 10);
  if (!top.length) return top;
  const ids = top.map((d) => new Types.ObjectId(d.id));
  const { Policy, FamilyGroup } = tenantModels();
  const [policies, groups, agents] = await Promise.all([
    Policy.find({ ...policyScope(), customerId: { $in: ids } }).select('customerId policyNumber type').lean(),
    FamilyGroup.find({ ...familyScope(), 'members.customerId': { $in: ids } }).select('name code members.customerId').lean(),
    agentRefs(top.map((d) => (d.agent ? new Types.ObjectId(d.agent) : null))),
  ]);
  return top.map((d) => {
    const g = groups.find((x) => x.members.some((m) => m.customerId?.toString() === d.id));
    return { ...d, group: g ? { _id: g._id.toString(), name: g.name, code: g.code ?? null } : null, agent: d.agent ? (agents.get(d.agent)?.name ?? null) : null, policies: policies.filter((p) => p.customerId.toString() === d.id).map((p) => `${p.policyNumber} (${p.type})`) };
  });
};

/** Pairs of probable duplicates in the member's customers (strong signals only), for review. */
export const duplicatePairs = async () => {
  const { Customer } = tenantModels();
  const scope = await customerScope();
  const group = async (field: 'phoneDigits' | 'email') =>
    Customer.aggregate<{ _id: string; ids: Types.ObjectId[]; names: string[] }>([
      { $match: { ...scope, [field]: { $type: 'string', $ne: '' } } },
      { $group: { _id: `$${field}`, ids: { $push: '$_id' }, names: { $push: '$name' }, n: { $sum: 1 } } },
      { $match: { n: { $gte: 2 } } },
      { $limit: 100 },
    ]);
  const [byPhone, byEmail] = await Promise.all([group('phoneDigits'), group('email')]);
  const out: { ids: string[]; names: string[]; reason: string }[] = [];
  // Same full mobile AND a matching name: likely the same person (a family often shares a number).
  for (const g of byPhone) {
    const names = g.names;
    const pairs: string[][] = [];
    for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) if (sameName(names[i], names[j])) pairs.push([g.ids[i].toString(), g.ids[j].toString()]);
    for (const pr of pairs) out.push({ ids: pr, names: pr.map((id) => names[g.ids.findIndex((x) => x.toString() === id)]), reason: `Same name and the same mobile number.` });
  }
  for (const g of byEmail) out.push({ ids: g.ids.map(String), names: g.names, reason: `Same email address (${g._id}).` });
  return out.slice(0, 100);
};
