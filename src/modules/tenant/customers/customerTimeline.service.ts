/**
 * A customer's activity in one list, newest first: notes, follow-ups, renewal stages, policy changes,
 * documents and changes to the customer record. With policyId: only that policy's events (Policy 360).
 *
 * Everything is read from the records that already hold it (nothing is copied into a log), each with
 * its own access rule: policies by policyScope, notes and files by recordScope, follow-ups only with
 * followups.read. Joined in memory: the history of one customer.
 */
import { Types } from 'mongoose';
import { getContext, getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { agentRefs } from '../agents/agent.directory.js';
import { policyScope } from '../policies/policyAccess.js';
import { familyScope } from './customerAccess.js';
import { accessibleCustomer, customerPolicy, recordScope } from './customerRecords.js';
import { presentNotes } from '../customerNotes/customerNote.service.js';
import { ICustomerNote } from '../customerNotes/customerNote.model.js';
import { effectiveStatus, followUpScope } from '../followups/followUp.service.js';
import { TimelineQuery } from './customer.validation.js';

type Note = Awaited<ReturnType<typeof presentNotes>>[number];
interface Entry {
  id: string;
  kind: 'note' | 'followup' | 'renewal' | 'policy' | 'document' | 'customer';
  at: Date;
  title: string;
  text: string | null;
  by: unknown;
  policy: { _id: string; policyNumber: string } | null;
  status?: string | null;
  changes?: { field: string; from: string | null; to: string | null }[];
  note?: Note;
}

const POLICY_TITLE: Record<string, string> = { created: 'Policy added', created_from_pdf: 'Policy added from its PDF', updated: 'Policy details changed', status: 'Policy status changed', agent_assigned: 'Agent changed', family_group: 'Group changed', customer_merged: 'Moved here by a customer merge' };
const CUSTOMER_TITLE: Record<string, string> = { created: 'Customer added', updated: 'Customer details changed', merged: 'Another customer was merged into this one', group_joined: 'Added to a group', group_left: 'Removed from a group' };
const words = (k: string) => k.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase().trim();

export const timeline = async (customerId: string, q: TimelineQuery) => {
  const customer = await accessibleCustomer(customerId);
  await customerPolicy(customer._id, q.policyId);
  const { Policy, CustomerNote, CustomerFile, FollowUp, RenewalRecord, FamilyGroup } = tenantModels();
  const wants = (k: Entry['kind']) => !q.kinds?.length || q.kinds.includes(k);
  const one = q.policyId ? { policyId: new Types.ObjectId(q.policyId) } : {};
  const policies = await Policy.find({ ...policyScope(), customerId: customer._id, ...(q.policyId ? { _id: one.policyId } : {}) }).select('policyNumber history').lean();
  const ids = policies.map((p) => p._id);
  const ref = new Map(policies.map((p) => [p._id.toString(), { _id: p._id.toString(), policyNumber: p.policyNumber }]));
  const scope = await recordScope([customer._id]);
  const canFollow = getContext()?.permissions?.includes('followups.read');

  const [notes, files, followUps, renewals, logs] = await Promise.all([
    CustomerNote.find({ $and: [scope, { deletedAt: null }, one] }).sort({ createdAt: -1 }).limit(1000).lean(),
    wants('document') ? CustomerFile.find({ $and: [scope, { deletedAt: null }, one] }).sort({ createdAt: -1 }).limit(500).lean() : [],
    wants('followup') && canFollow ? FollowUp.find({ $and: [{ $or: [{ policyId: { $in: ids } }, ...(q.policyId ? [] : [{ customerId: customer._id }])] }, await followUpScope()] }).select('-history').sort({ createdAt: -1 }).limit(500).lean() : [],
    wants('renewal') ? RenewalRecord.find({ policyId: { $in: ids } }).lean() : [],
    wants('customer') && !q.policyId ? AuditService.listForResource('Customer', customer._id.toString(), 200, Object.keys(CUSTOMER_TITLE).map((a) => `tenant.customer.${a}`)) : [],
  ]);

  const out: Entry[] = [];
  if (wants('note')) {
    const shown = await presentNotes(notes as ICustomerNote[]);
    shown.forEach((n, i) => out.push({ id: `note:${n._id}`, kind: 'note', at: n.createdAt, title: n.type, text: n.content, by: notes[i].createdBy, policy: n.policy, note: n }));
  }
  const fromNotes = new Set(notes.map((n) => n.followUpId?.toString()).filter(Boolean));
  const attached = new Set(notes.flatMap((n) => (n.attachmentIds ?? []).map(String)));
  for (const f of files) {
    if (attached.has(f._id.toString())) continue;
    out.push({ id: `file:${f._id}`, kind: 'document', at: f.createdAt, title: 'Document uploaded', text: `${f.name} (${f.category})`, by: f.createdBy, policy: (f.policyId && ref.get(f.policyId.toString())) || null });
  }
  for (const f of followUps) {
    const policy = (f.policyId && ref.get(f.policyId.toString())) || null;
    if (!fromNotes.has(f._id.toString())) out.push({ id: `followup:${f._id}`, kind: 'followup', at: f.createdAt, title: `${f.type ?? 'General'} follow-up scheduled`, text: f.notes ?? null, by: f.createdBy, policy, status: effectiveStatus(f) });
    if (f.closedAt) out.push({ id: `followup:${f._id}:closed`, kind: 'followup', at: f.closedAt, title: `${f.type ?? 'General'} follow-up ${f.status.toLowerCase()}`, text: f.outcome ?? null, by: f.closedBy, policy, status: f.status });
  }
  for (const r of renewals) {
    r.history.forEach((h, i) => out.push({ id: `renewal:${r._id}:${i}`, kind: 'renewal', at: h.at, title: `Renewal: ${h.from ? `${h.from} → ` : ''}${h.to}`, text: h.remark ?? null, by: h.by, policy: ref.get(r.policyId.toString()) ?? null, status: h.to }));
  }
  if (wants('policy')) {
    const history = policies.flatMap((p) => (p.history ?? []).map((h, i) => ({ p, h, i })));
    const oid = (v?: string | null) => (v && Types.ObjectId.isValid(v) ? new Types.ObjectId(v) : null);
    const idsOf = (action: string) => history.filter((x) => x.h.action === action).flatMap((x) => [oid(x.h.from), oid(x.h.to)]).filter((x): x is Types.ObjectId => !!x);
    const [agents, groups] = await Promise.all([agentRefs(idsOf('agent_assigned')), FamilyGroup.find({ ...familyScope(), _id: { $in: idsOf('family_group') } }).select('name code').lean()]);
    const groupName = new Map(groups.map((g) => [g._id.toString(), g.code ? `${g.name} (${g.code})` : g.name]));
    const show = (action: string, v?: string | null) => {
      if (!v) return action === 'agent_assigned' ? 'Not assigned' : action === 'family_group' ? 'No group' : null;
      if (action === 'agent_assigned') return agents.get(v)?.name ?? 'Former member';
      if (action === 'family_group') return groupName.get(v) ?? 'A group';
      return v;
    };
    for (const { p, h, i } of history) {
      const [from, to] = [show(h.action, h.from), show(h.action, h.to)];
      const hideValues = h.action === 'customer_merged' || h.action.startsWith('created');
      out.push({ id: `policy:${p._id}:${i}`, kind: 'policy', at: h.at, title: POLICY_TITLE[h.action] ?? words(h.action), text: hideValues ? null : [from, to].filter(Boolean).join(' → ') || null, by: h.by, policy: ref.get(p._id.toString())!, ...(h.changes?.length ? { changes: h.changes.map((c) => ({ field: c.field, from: c.from ?? null, to: c.to ?? null })) } : {}) });
    }
  }
  const tenantId = getTenantId()?.toString();
  for (const l of logs) {
    // The audit log is a platform collection: only this company's entries.
    if (l.metadata?.tenantId !== tenantId) continue;
    const action = l.action.split('.').pop()!;
    const fields = Array.isArray(l.metadata.fields) ? (l.metadata.fields as string[]).map(words).join(', ') : null;
    out.push({ id: `customer:${l._id}`, kind: 'customer', at: l.at, title: CUSTOMER_TITLE[action] ?? words(action), text: action === 'merged' ? String(l.metadata.mergedName ?? '') : action.startsWith('group_') ? String(l.metadata.group ?? '') : fields, by: l.actor.id && Types.ObjectId.isValid(l.actor.id) ? new Types.ObjectId(l.actor.id) : null, policy: null });
  }

  const text = q.search?.toLowerCase();
  const rows = out
    .filter((e) => wants(e.kind))
    .filter((e) => !q.noteType || (e.kind === 'note' && e.title === q.noteType))
    .filter((e) => !text || [e.title, e.text, e.policy?.policyNumber].some((t) => t?.toLowerCase().includes(text)))
    .sort((a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id));
  const page = rows.slice((q.page - 1) * q.limit, q.page * q.limit);
  return { events: await attachUsers(page, ['by']), total: rows.length, page: q.page, limit: q.limit, totalPages: Math.max(1, Math.ceil(rows.length / q.limit)) };
};
