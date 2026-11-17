/**
 * Platform masters: insurer groups, legal insurers and insurance types (Super Admin edits; every
 * company reads). Writes are audited. A name or alias already used by another insurer is refused
 * (NAME_IN_USE, with that insurer), so two legal insurers can never be confused. Records are never
 * deleted (policies and company lists refer to them): they are deactivated instead.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import * as AuditService from '../audit/audit.service.js';
import { CatalogInsurer, FORM_TYPES, ICatalogInsurer, InsuranceTypeMaster, InsurerGroup, insurerKeys, subTypeFieldFor } from './masters.model.js';
import { ensureMasters } from './masters.seed.js';
import { insurerRef } from './masters.match.js';

type Actor = Types.ObjectId;
const audit = (actor: Actor, action: string, resourceType: 'InsurerGroup' | 'CatalogInsurer' | 'InsuranceType', id: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({ actor: { kind: 'user', id: actor.toString() }, action: `platform.master.${action}`, resourceType, resourceId: id.toString(), metadata });

const toId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound('Not found');
  return new Types.ObjectId(id);
};

const duplicateCode = (error: unknown, what: string) => {
  if ((error as { code?: number }).code === 11000) {
    const pattern = (error as { keyPattern?: Record<string, unknown> }).keyPattern ?? {};
    if ('code' in pattern) return ApiError.conflict(`Another ${what} already uses this code.`, 'DUPLICATE');
  }
  return error;
};

const groupMap = async () => new Map((await InsurerGroup.find({}).lean()).map((g) => [g._id.toString(), g]));

// ---------- groups ----------
export const listGroups = async () => {
  await ensureMasters();
  const [groups, counts] = await Promise.all([
    InsurerGroup.find({}).sort({ name: 1 }).lean(),
    CatalogInsurer.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { groupId: { $ne: null } } }, { $group: { _id: '$groupId', n: { $sum: 1 } } }]),
  ]);
  const n = new Map(counts.map((c) => [c._id.toString(), c.n]));
  return groups.map((g) => ({ ...g, insurerCount: n.get(g._id.toString()) ?? 0 }));
};
export const createGroup = async (input: { code: string; name: string; active?: boolean }, actor: Actor) => {
  const g = await InsurerGroup.create({ ...input, code: input.code.toUpperCase(), source: 'superadmin' }).catch((e) => {
    throw duplicateCode(e, 'group');
  });
  await audit(actor, 'group.created', 'InsurerGroup', g._id, { code: g.code });
  return g.toJSON();
};
export const updateGroup = async (id: string, input: { name?: string; active?: boolean }, actor: Actor) => {
  const g = await InsurerGroup.findByIdAndUpdate(toId(id), { $set: input }, { returnDocument: 'after', runValidators: true }).lean();
  if (!g) throw ApiError.notFound('Group not found');
  await audit(actor, 'group.updated', 'InsurerGroup', g._id, input);
  return g;
};

// ---------- insurers ----------
export const listInsurers = async (q: { groupId?: string; search?: string; active?: string } = {}) => {
  await ensureMasters();
  const filter: Record<string, unknown> = {};
  if (q.groupId) filter.groupId = q.groupId === 'none' ? null : toId(q.groupId);
  if (q.active === 'true' || q.active === 'false') filter.active = q.active === 'true';
  const [rows, groups] = await Promise.all([CatalogInsurer.find(filter).sort({ displayName: 1 }).lean(), groupMap()]);
  const s = (q.search ?? '').trim().toLowerCase();
  return rows
    .filter((i) => !s || [i.displayName, i.legalName, i.code, ...i.aliases].some((v) => v.toLowerCase().includes(s)))
    .map((i) => ({ ...insurerRef(i, groups), aliases: i.aliases, active: i.active, source: i.source, createdAt: i.createdAt, updatedAt: i.updatedAt }));
};

/** Refuses a name / alias that another insurer already uses (says which one). */
const assertNamesFree = async (candidate: Pick<ICatalogInsurer, 'displayName' | 'legalName' | 'aliases'>, selfId?: Types.ObjectId) => {
  const keys = insurerKeys(candidate);
  const clash = await CatalogInsurer.findOne({ keys: { $in: keys }, ...(selfId ? { _id: { $ne: selfId } } : {}) }).select('displayName legalName keys').lean();
  if (clash) {
    const shared = keys.find((k) => clash.keys.includes(k));
    throw ApiError.conflict(`"${shared}" is already a name of ${clash.legalName}. Two legal insurers can't share a name; edit that insurer instead.`, 'NAME_IN_USE');
  }
};
const assertGroup = async (groupId?: string | null) => {
  if (!groupId) return null;
  const g = await InsurerGroup.findById(toId(groupId)).select('_id').lean();
  if (!g) throw ApiError.badRequest('Group not found.');
  return g._id;
};

export const createInsurer = async (input: { code: string; displayName: string; legalName: string; category: ICatalogInsurer['category']; groupId?: string | null; aliases?: string[]; active?: boolean }, actor: Actor) => {
  const aliases = [...new Set(input.aliases ?? [])];
  await assertNamesFree({ ...input, aliases });
  const doc = await CatalogInsurer.create({ ...input, code: input.code.toUpperCase(), aliases, groupId: await assertGroup(input.groupId), source: 'superadmin' }).catch((e) => {
    throw duplicateCode(e, 'insurer');
  });
  await audit(actor, 'insurer.created', 'CatalogInsurer', doc._id, { code: doc.code, legalName: doc.legalName });
  return (await listInsurers()).find((i) => i.id === doc._id.toString());
};

export const updateInsurer = async (id: string, input: Partial<{ displayName: string; legalName: string; category: ICatalogInsurer['category']; groupId: string | null; aliases: string[]; active: boolean }>, actor: Actor) => {
  const doc = await CatalogInsurer.findById(toId(id));
  if (!doc) throw ApiError.notFound('Insurer not found');
  const next = { displayName: input.displayName ?? doc.displayName, legalName: input.legalName ?? doc.legalName, aliases: input.aliases ? [...new Set(input.aliases)] : doc.aliases };
  await assertNamesFree(next, doc._id);
  doc.set({ ...input, aliases: next.aliases, ...(input.groupId !== undefined ? { groupId: await assertGroup(input.groupId) } : {}) });
  await doc.save();
  await audit(actor, 'insurer.updated', 'CatalogInsurer', doc._id, { fields: Object.keys(input) });
  return (await listInsurers()).find((i) => i.id === doc._id.toString());
};

// ---------- insurance types ----------
export const listTypes = async () => {
  await ensureMasters();
  return InsuranceTypeMaster.find({}).sort({ sortOrder: 1, name: 1 }).lean();
};
type TypeInput = { code: string; name: string; formType: (typeof FORM_TYPES)[number]; description?: string | null; category?: string | null; subTypeField?: string | null; aliases?: string[]; active?: boolean; sortOrder?: number; subTypes?: { code: string; name: string; aliases: string[]; active: boolean }[] };
const noSubTypesHere = (formType: string) =>
  ApiError.badRequest(
    formType === 'Other'
      ? 'Types on the Other form are recognised by their category, so they have no sub-types.'
      : `The ${formType} policy form has no sub-type field, so this type can't have sub-types.`,
    'SUBTYPES_NOT_SUPPORTED'
  );

export const createType = async (input: TypeInput, actor: Actor) => {
  // Category only means something on the Other form (it identifies the type's policies).
  const category = input.formType === 'Other' ? input.category?.trim() || null : null;
  if (input.formType === 'Other' && !category) throw ApiError.badRequest('A type on the Other form needs a category, which is how its policies are recognised.');
  // The sub-type field is fixed by the policy form: derived, never taken from the request.
  const subTypeField = subTypeFieldFor(input.formType, category);
  if (!subTypeField && input.subTypes?.length) throw noSubTypesHere(input.formType);
  let doc;
  try {
    doc = await InsuranceTypeMaster.create({ ...input, category, subTypeField, source: 'superadmin' });
  } catch (e) {
    throw duplicateCode(e, 'insurance type');
  }
  await audit(actor, 'type.created', 'InsuranceType', doc._id, { code: doc.code });
  return doc.toJSON();
};
export const updateType = async (id: string, input: Partial<TypeInput>, actor: Actor) => {
  const doc = await InsuranceTypeMaster.findById(toId(id));
  if (!doc) throw ApiError.notFound('Insurance type not found');
  // Sub-type codes are what policies store: one in use can't disappear (deactivate it instead).
  if (input.subTypes) {
    const kept = new Set(input.subTypes.map((s) => s.code));
    const dropped = doc.subTypes.filter((s) => !kept.has(s.code)).map((s) => s.code);
    if (dropped.length) throw ApiError.badRequest(`Sub-type codes can't be removed (policies may use them): ${dropped.join(', ')}. Deactivate them instead.`, 'SUBTYPE_IN_USE');
  }
  const { subTypeField: _ignored, ...changes } = input;
  if ('category' in changes) {
    if (doc.formType !== 'Other') changes.category = null;
    else {
      changes.category = changes.category?.trim() || null;
      // A type recognised by its category can't lose it (it would become a second catch-all).
      if (doc.category && !changes.category) throw ApiError.badRequest('A type on the Other form needs a category, which is how its policies are recognised.');
    }
  }
  const subTypeField = subTypeFieldFor(doc.formType, 'category' in changes ? changes.category : doc.category);
  if (!subTypeField && changes.subTypes) {
    const existing = new Set(doc.subTypes.map((s) => s.code));
    if (changes.subTypes.some((s) => !existing.has(s.code))) throw noSubTypesHere(doc.formType);
  }
  doc.set({ ...changes, subTypeField });
  await doc.save();
  await audit(actor, 'type.updated', 'InsuranceType', doc._id, { fields: Object.keys(input) });
  return doc.toJSON();
};
