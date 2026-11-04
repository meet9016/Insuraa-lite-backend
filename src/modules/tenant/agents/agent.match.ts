/**
 * Which existing agent / sub-agent a policy PDF's printed agent probably is. Suggestions only:
 * the user confirms the assignment (or creates a new sub-agent) on the review screen.
 *
 * Signals (only ACTIVE agents of the current company are considered):
 *   strong      the same agent code; the same full mobile number; earlier policies printed with the
 *               same agent code are assigned to this agent
 *   supporting  the same name (titles, initials and spacing ignored); earlier policies from the same
 *               IMD are assigned to this agent
 * Confidence as for families: High = a strong signal, Medium = two supporting, Low = one supporting.
 * autoAgentId (pre-selected on the form, still confirmed by saving) is set only when exactly one
 * agent has a strong signal. Similar names alone are never pre-selected.
 */
import { Types } from 'mongoose';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { parseMobile, sameName } from '../../../core/validation/contact.js';
import { Confidence, Reason, confidenceOf } from '../familyGroups/familyMatch.service.js';
import { loadAgents } from './agent.directory.js';

export interface AgentCandidate {
  id: string;
  name: string;
  agentCode: string | null;
  parentName: string | null;
  confidence: Confidence;
  reasons: Reason[];
}

export interface PrintedAgent {
  name?: string | null;
  code?: string | null;
  phone?: string | null;
  imdName?: string | null;
}

const RANK: Record<Confidence, number> = { High: 3, Medium: 2, Low: 1 };
const codeKey = (v?: string | null) => (v ?? '').trim().toUpperCase().replace(/\s+/g, '');

export const suggestAgents = async (printed: PrintedAgent) => {
  const code = codeKey(printed.code);
  const phone = parseMobile(printed.phone);
  const imd = (printed.imdName ?? '').trim();
  const extracted = { name: printed.name?.trim() || null, code: printed.code?.trim() || null, phone: printed.phone?.trim() || null, imdName: imd || null };
  if (!code && !phone?.digits && !(printed.name ?? '').trim() && !imd) return { extracted, candidates: [] as AgentCandidate[], autoAgentId: null as string | null };

  const all = (await loadAgents()).filter((a) => a.status === 'active');
  const { Policy } = tenantModels();
  // How earlier policies with the same printed code / IMD were assigned.
  const history = async (match: Record<string, unknown>) =>
    new Map(
      (await Policy.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { ...match, agentId: { $ne: null } } }, { $group: { _id: '$agentId', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 5 }])).map((r) => [r._id.toString(), r.n])
    );
  const [byCode, byImd] = await Promise.all([
    code ? history({ 'intermediary.code': { $regex: `^\\s*${escapeRegex(printed.code!.trim())}\\s*$`, $options: 'i' } }) : Promise.resolve(new Map<string, number>()),
    imd ? history({ imdName: { $regex: `^\\s*${escapeRegex(imd)}\\s*$`, $options: 'i' } }) : Promise.resolve(new Map<string, number>()),
  ]);

  const candidates: AgentCandidate[] = [];
  for (const a of all) {
    const reasons: Reason[] = [];
    const id = a.id.toString();
    if (code && codeKey(a.profile?.agentCode) === code) reasons.push({ strength: 'strong', text: `Same agent code (${a.profile!.agentCode}).` });
    const theirPhones = [a.profile?.workPhone, a.user?.phone].map((p) => parseMobile(p)?.digits).filter(Boolean);
    if (phone?.digits && theirPhones.includes(phone.digits)) reasons.push({ strength: 'strong', text: 'Same mobile number.' });
    if (byCode.get(id)) reasons.push({ strength: 'strong', text: `${byCode.get(id)} earlier polic${byCode.get(id) === 1 ? 'y' : 'ies'} with agent code ${printed.code!.trim()} are assigned to them.` });
    if (printed.name && sameName(a.name, printed.name)) reasons.push({ strength: 'supporting', text: `Same name (${a.name}).` });
    if (byImd.get(id)) reasons.push({ strength: 'supporting', text: `Handles ${byImd.get(id)} other polic${byImd.get(id) === 1 ? 'y' : 'ies'} from IMD ${imd}.` });
    const confidence = confidenceOf(reasons);
    if (!confidence) continue;
    const parent = a.profile?.parentAgentId ? all.find((p) => p.id.equals(a.profile!.parentAgentId!)) : null;
    candidates.push({ id, name: a.name, agentCode: a.profile?.agentCode ?? null, parentName: parent?.name ?? null, confidence, reasons });
  }
  candidates.sort((x, y) => RANK[y.confidence] - RANK[x.confidence] || y.reasons.length - x.reasons.length);
  const strong = candidates.filter((c) => c.confidence === 'High');
  return { extracted, candidates: candidates.slice(0, 5), autoAgentId: strong.length === 1 ? strong[0].id : null };
};
