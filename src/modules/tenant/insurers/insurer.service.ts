/**
 * The company's own insurance companies and their plans, in the tenant's database
 * (tenantModels()), linked to the platform catalogue of legal insurers (Company Master).
 *
 * - Names are matched case- and punctuation-insensitively (insurerKey / planKey, insurer.lookup.ts)
 *   and through the catalogue, so variations never create duplicates.
 * - list(): every entry with its legal insurer, group and category (from the catalogue), its plans
 *   and how many policies use it. Unlinked entries whose name is exactly a catalogue name are linked
 *   once per company per server run (never a guess).
 * - Linking, renaming, aliases, activation and merging are company settings (settings.manage).
 *   Merging moves the policies (and plans) of one entry to another and removes it; two entries
 *   linked to DIFFERENT legal insurers are never merged.
 * - An entry used by policies can't be removed (deactivate it instead).
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { CatalogInsurer, InsurerGroup } from '../../platform/masters/masters.model.js';
import { insurerRef, matchInsurer } from '../../platform/masters/masters.match.js';
import { ensureMasters } from '../../platform/masters/masters.seed.js';
import { insurerKey, planKey } from './insurer.model.js';
import { findCompanyByCatalog, findCompanyByName, findPlanByName } from './insurer.lookup.js';

const validId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound('Not found');
  return new Types.ObjectId(id);
};

const duplicate = (error: unknown, message: string) => {
  if ((error as { code?: number }).code === 11000) throw ApiError.conflict(message, 'DUPLICATE');
  throw error;
};

const audit = (actor: Types.ObjectId, action: string, id: Types.ObjectId, metadata: Record<string, unknown> = {}) =>
  AuditService.record({ actor: { kind: 'user', id: actor.toString() }, action: `tenant.insurer.${action}`, resourceType: 'InsuranceCompany', resourceId: id.toString(), metadata: { tenantId: getTenantId()?.toString(), ...metadata } });

const linked = new Set<string>();
/** Links unlinked entries whose name is EXACTLY a catalogue name or alias (High), once per company. */
const autoLink = async () => {
  const tenant = getTenantId()?.toString();
  if (!tenant || linked.has(tenant)) return;
  const { InsuranceCompany } = tenantModels();
  const unlinked = await InsuranceCompany.find({ $or: [{ catalogInsurerId: null }, { catalogInsurerId: { $exists: false } }] }).select('name').lean();
  for (const c of unlinked) {
    const m = await matchInsurer(c.name);
    if (!m.insurer) continue;
    const id = new Types.ObjectId(m.insurer.id);
    if (await findCompanyByCatalog(id)) continue;
    await InsuranceCompany.updateOne({ _id: c._id, catalogInsurerId: null }, { $set: { catalogInsurerId: id } }).catch(() => undefined);
  }
  linked.add(tenant);
};

const catalogInfo = async (ids: Types.ObjectId[]) => {
  const [insurers, groups] = await Promise.all([CatalogInsurer.find({ _id: { $in: ids } }).lean(), InsurerGroup.find({}).lean()]);
  const groupById = new Map(groups.map((g) => [g._id.toString(), g]));
  return new Map(insurers.map((i) => [i._id.toString(), insurerRef(i, groupById)]));
};

export const list = async (q: { includeInactive?: boolean } = {}) => {
  await ensureMasters();
  await autoLink();
  const { InsuranceCompany, CompanyPlan, Policy } = tenantModels();
  const [companies, plans, usage] = await Promise.all([
    InsuranceCompany.find(q.includeInactive ? {} : { active: { $ne: false } }).sort({ name: 1 }).lean(),
    CompanyPlan.find({}).sort({ name: 1 }).lean(),
    Policy.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { insuranceCompanyId: { $ne: null } } }, { $group: { _id: '$insuranceCompanyId', n: { $sum: 1 } } }]),
  ]);
  const catalog = await catalogInfo(companies.map((c) => c.catalogInsurerId).filter((x): x is Types.ObjectId => !!x));
  const used = new Map(usage.map((u) => [u._id.toString(), u.n]));
  return companies.map((c) => ({
    id: c._id.toString(),
    name: c.name,
    active: c.active !== false,
    aliases: c.aliases ?? [],
    source: c.source ?? 'manual',
    catalog: c.catalogInsurerId ? (catalog.get(c.catalogInsurerId.toString()) ?? null) : null,
    usage: used.get(c._id.toString()) ?? 0,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    plans: plans.filter((p) => p.companyId.equals(c._id)).map((p) => ({ id: p._id.toString(), name: p.name })),
  }));
};

const one = async (id: Types.ObjectId) => (await list({ includeInactive: true })).find((c) => c.id === id.toString())!;

export const addCompany = async (name: string, by: Types.ObjectId) => {
  const { InsuranceCompany } = tenantModels();
  const existing = await findCompanyByName(name);
  if (existing) throw ApiError.conflict(`This insurance company is already in your list (as "${existing.name}").`, 'DUPLICATE');
  const m = await matchInsurer(name);
  const doc = await InsuranceCompany.create({ name, key: insurerKey(name), catalogInsurerId: m.insurer ? new Types.ObjectId(m.insurer.id) : null, source: 'manual', createdBy: by }).catch((e) =>
    duplicate(e, 'This insurance company is already in your list.')
  );
  await audit(by, 'created', doc!._id, { name, catalogInsurerId: m.insurer?.id ?? null });
  return one(doc!._id);
};

/** Adds a catalogue insurer to the company's list (or returns the entry that already has it). */
export const addFromCatalog = async (catalogInsurerId: string, by: Types.ObjectId) => {
  const insurer = await CatalogInsurer.findOne({ _id: validId(catalogInsurerId), active: true }).lean();
  if (!insurer) throw ApiError.notFound('Insurer not found in the catalogue');
  const existing = await findCompanyByCatalog(insurer._id);
  if (existing) return one(existing._id);
  const byName = await findCompanyByName(insurer.displayName);
  const { InsuranceCompany } = tenantModels();
  if (byName) {
    await InsuranceCompany.updateOne({ _id: byName._id, catalogInsurerId: null }, { $set: { catalogInsurerId: insurer._id } });
    return one(byName._id);
  }
  const doc = await InsuranceCompany.create({ name: insurer.displayName, key: insurerKey(insurer.displayName), catalogInsurerId: insurer._id, source: 'catalog', createdBy: by });
  await audit(by, 'created', doc._id, { name: doc.name, catalogInsurerId: insurer._id.toString() });
  return one(doc._id);
};

export const update = async (id: string, input: { name?: string; active?: boolean; aliases?: string[]; catalogInsurerId?: string | null }, by: Types.ObjectId) => {
  const { InsuranceCompany } = tenantModels();
  const company = await InsuranceCompany.findById(validId(id));
  if (!company) throw ApiError.notFound('Insurance company not found');
  if (input.name !== undefined && insurerKey(input.name) !== company.key) {
    const clash = await findCompanyByName(input.name);
    if (clash && !clash._id.equals(company._id)) throw ApiError.conflict(`"${clash.name}" already has this name.`, 'DUPLICATE');
    company.name = input.name;
    company.key = insurerKey(input.name);
  }
  if (input.active !== undefined) company.active = input.active;
  if (input.aliases !== undefined) company.aliases = [...new Set(input.aliases.map((a) => a.trim()).filter(Boolean))];
  if (input.catalogInsurerId !== undefined) {
    if (input.catalogInsurerId === null) company.catalogInsurerId = null;
    else {
      const insurer = await CatalogInsurer.findOne({ _id: validId(input.catalogInsurerId), active: true }).select('_id legalName').lean();
      if (!insurer) throw ApiError.badRequest('Insurer not found in the catalogue.');
      const other = await findCompanyByCatalog(insurer._id);
      if (other && !other._id.equals(company._id)) throw ApiError.conflict(`"${other.name}" is already linked to ${insurer.legalName}. Merge the two entries instead.`, 'ALREADY_LINKED');
      company.catalogInsurerId = insurer._id;
    }
  }
  await company.save().catch((e) => duplicate(e, 'Another entry already has this name.'));
  await audit(by, 'updated', company._id, { fields: Object.keys(input) });
  return one(company._id);
};

/**
 * Merges `sourceId` into `targetId`: its policies (and plans) move to the target, the source's name
 * becomes an alias of the target, and the source is removed. Refused when both are linked to
 * different legal insurers.
 */
export const merge = async (sourceId: string, targetId: string, by: Types.ObjectId) => {
  const { InsuranceCompany, CompanyPlan, Policy } = tenantModels();
  const [source, target] = await Promise.all([InsuranceCompany.findById(validId(sourceId)), InsuranceCompany.findById(validId(targetId))]);
  if (!source || !target) throw ApiError.notFound('Insurance company not found');
  if (source._id.equals(target._id)) throw ApiError.badRequest('Choose two different entries.');
  if (source.catalogInsurerId && target.catalogInsurerId && !source.catalogInsurerId.equals(target.catalogInsurerId)) {
    throw ApiError.badRequest('These entries are linked to different legal insurers, so they are not duplicates and cannot be merged.', 'DIFFERENT_INSURERS');
  }
  // Plans: same-named plans are combined; the others move.
  const plans = await CompanyPlan.find({ companyId: source._id }).lean();
  for (const p of plans) {
    const same = await findPlanByName(target._id, p.name);
    if (same) {
      await Policy.updateMany({ companyPlanId: p._id }, { $set: { companyPlanId: same._id } });
      await CompanyPlan.deleteOne({ _id: p._id });
    } else {
      await CompanyPlan.updateOne({ _id: p._id }, { $set: { companyId: target._id, key: planKey(p.name) } });
    }
  }
  const moved = await Policy.updateMany(
    { insuranceCompanyId: source._id },
    { $set: { insuranceCompanyId: target._id, insurer: target.name }, $push: { history: { at: new Date(), by, action: 'insurer_merged', from: source.name, to: target.name } } }
  );
  target.aliases = [...new Set([...(target.aliases ?? []), source.name, ...(source.aliases ?? [])])].filter((a) => insurerKey(a) !== target.key);
  if (!target.catalogInsurerId && source.catalogInsurerId) target.catalogInsurerId = source.catalogInsurerId;
  await InsuranceCompany.deleteOne({ _id: source._id });
  await target.save();
  await audit(by, 'merged', target._id, { from: source.name, fromId: source._id.toString(), policiesMoved: moved.modifiedCount });
  return { ...(await one(target._id)), policiesMoved: moved.modifiedCount };
};

export const addPlan = async (companyId: string, name: string, by: Types.ObjectId) => {
  const { InsuranceCompany, CompanyPlan } = tenantModels();
  const company = await InsuranceCompany.findById(validId(companyId)).lean();
  if (!company) throw ApiError.notFound('Insurance company not found');
  if (await findPlanByName(company._id, name)) throw ApiError.conflict(`This plan is already in ${company.name}'s list.`, 'DUPLICATE');
  const plan = await CompanyPlan.create({ companyId: company._id, name, key: planKey(name), createdBy: by }).catch((e) => duplicate(e, `This plan is already in ${company.name}'s list.`));
  return { id: plan!._id.toString(), name: plan!.name, companyId: company._id.toString() };
};

export const removeCompany = async (id: string) => {
  const { InsuranceCompany, CompanyPlan, Policy } = tenantModels();
  const _id = validId(id);
  if (await Policy.exists({ insuranceCompanyId: _id })) throw ApiError.conflict('Policies use this insurance company; it cannot be removed. Deactivate it instead.', 'IN_USE');
  await CompanyPlan.deleteMany({ companyId: _id });
  await InsuranceCompany.deleteOne({ _id });
};

export const removePlan = async (companyId: string, planId: string) => {
  const { CompanyPlan, Policy } = tenantModels();
  const _id = validId(planId);
  if (await Policy.exists({ companyPlanId: _id })) throw ApiError.conflict('Policies use this plan; it cannot be removed.', 'IN_USE');
  await CompanyPlan.deleteOne({ _id, companyId: validId(companyId) });
};

/** The platform catalogue (read-only for companies), with whether this company has each insurer. */
export const catalog = async () => {
  await ensureMasters();
  const [insurers, groups, mine] = await Promise.all([
    CatalogInsurer.find({ active: true }).sort({ displayName: 1 }).lean(),
    InsurerGroup.find({ active: true }).sort({ name: 1 }).lean(),
    tenantModels().InsuranceCompany.find({ catalogInsurerId: { $ne: null } }).select('catalogInsurerId').lean(),
  ]);
  const have = new Set(mine.map((m) => m.catalogInsurerId!.toString()));
  const groupById = new Map(groups.map((g) => [g._id.toString(), g]));
  return {
    groups: groups.map((g) => ({ id: g._id.toString(), code: g.code, name: g.name })),
    insurers: insurers.map((i) => ({ ...insurerRef(i, groupById), aliases: i.aliases, inMyList: have.has(i._id.toString()) })),
  };
};

/** How a printed name resolves: the catalogue insurer and this company's entry for it. */
export const match = async (name: string) => {
  const m = await matchInsurer(name);
  const entry = m.insurer ? await findCompanyByCatalog(new Types.ObjectId(m.insurer.id)) : await findCompanyByName(name);
  return { ...m, companyEntry: entry ? { id: entry._id.toString(), name: entry.name } : null };
};
