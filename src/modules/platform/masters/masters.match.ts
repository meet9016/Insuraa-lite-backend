/**
 * Matching printed names (policy PDFs, forms) against the platform masters.
 *
 * Insurer (matchInsurer):
 *   High    the comparable name (insurerKey) is a name or alias of exactly one legal insurer
 *           ("HDFC Life Insurance Co. Ltd." -> HDFC Life). Only High is chosen automatically.
 *   Medium  the printed name contains one insurer's full name plus other words
 *           ("HDFC ERGO General Insurance - Health Division") — suggested, the user confirms.
 *   Low     only a group / brand is printed ("HDFC"): every insurer of the group is offered.
 *   A group name never resolves to one insurer by itself, and two legal insurers are never merged:
 *   each name belongs to one insurer (unique keys, masters.model.ts).
 * Insurance type (matchInsuranceType): the detected form type, the Other-form category
 * (policy_category, e.g. "Personal Accident"), aliases in the printed product text, and the
 * sub-type value matched by code, name or alias.
 */
import { insurerKey } from '../../tenant/insurers/insurer.model.js';
import { CatalogInsurer, ICatalogInsurer, IInsuranceTypeMaster, InsuranceTypeMaster, InsurerGroup } from './masters.model.js';
import { ensureMasters } from './masters.seed.js';

export type Confidence = 'High' | 'Medium' | 'Low';

export interface InsurerRef {
  id: string;
  code: string;
  displayName: string;
  legalName: string;
  category: string;
  group: { id: string; code: string; name: string } | null;
}
export interface InsurerCandidate extends InsurerRef {
  confidence: Confidence;
  reasons: string[];
}
export interface InsurerMatch {
  printed: string | null;
  /** Chosen automatically (one High match), else null. */
  insurer: InsurerRef | null;
  candidates: InsurerCandidate[];
}

const words = (k: string) => k.split(' ').filter(Boolean);

export const insurerRef = (i: Pick<ICatalogInsurer, '_id' | 'code' | 'displayName' | 'legalName' | 'category' | 'groupId'>, groups: Map<string, { _id: unknown; code: string; name: string }>): InsurerRef => {
  const g = i.groupId ? groups.get(i.groupId.toString()) : undefined;
  return { id: i._id.toString(), code: i.code, displayName: i.displayName, legalName: i.legalName, category: i.category, group: g ? { id: String(g._id), code: g.code, name: g.name } : null };
};

const loadCatalog = async () => {
  await ensureMasters();
  const [insurers, groups] = await Promise.all([CatalogInsurer.find({ active: true }).lean(), InsurerGroup.find({ active: true }).lean()]);
  return { insurers, groups, groupById: new Map(groups.map((g) => [g._id.toString(), g])) };
};

export const matchInsurer = async (printed?: string | null): Promise<InsurerMatch> => {
  const name = (printed ?? '').trim();
  const key = insurerKey(name);
  if (!name || !key) return { printed: name || null, insurer: null, candidates: [] };
  const { insurers, groups, groupById } = await loadCatalog();
  const ref = (i: ICatalogInsurer) => insurerRef(i, groupById);

  // Only a group / brand name: offer all its insurers, never pick one.
  const group = groups.find((g) => insurerKey(g.name) === key || g.code.toLowerCase() === key.replace(/\s+/g, '_'));
  const members = group ? insurers.filter((i) => i.groupId?.equals(group._id)) : [];
  if (group && members.length > 1) {
    return {
      printed: name,
      insurer: null,
      candidates: members.map((i) => ({ ...ref(i), confidence: 'Low' as const, reasons: [`Only the ${group.name} group is printed; it has ${members.length} separate legal insurers. Choose the right one.`] })),
    };
  }
  const exact = insurers.filter((i) => i.keys.includes(key));
  if (exact.length === 1) {
    const i = exact[0];
    const which = insurerKey(i.legalName) === key ? 'legal name' : insurerKey(i.displayName) === key ? 'name' : 'known alternate name';
    return { printed: name, insurer: ref(i), candidates: [{ ...ref(i), confidence: 'High', reasons: [`Same ${which} as ${i.legalName}.`] }] };
  }
  // The printed name contains an insurer's full name (longest first).
  const tokens = new Set(words(key));
  const contained = insurers
    .map((i) => ({ i, k: i.keys.filter((k) => words(k).length >= 2 && words(k).every((w) => tokens.has(w))).sort((a, b) => words(b).length - words(a).length)[0] }))
    .filter((x) => !!x.k)
    .sort((a, b) => words(b.k!).length - words(a.k!).length);
  if (contained.length) {
    const best = words(contained[0].k!).length;
    const top = contained.filter((x) => words(x.k!).length === best);
    return {
      printed: name,
      insurer: null,
      candidates: top.map(({ i, k }) => ({ ...ref(i), confidence: top.length === 1 ? ('Medium' as const) : ('Low' as const), reasons: [`The printed name contains "${k}" (${i.legalName}) plus other words. Check it.`] })),
    };
  }
  return { printed: name, insurer: null, candidates: [] };
};

export interface TypeMatch {
  typeCode: string | null;
  typeName: string | null;
  formType: string | null;
  subTypeField: string | null;
  subTypeCode: string | null;
  subTypeName: string | null;
  confidence: Confidence | null;
  reasons: string[];
}

const norm = (s?: string | null) => (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export const listTypes = async (activeOnly = true): Promise<IInsuranceTypeMaster[]> => {
  await ensureMasters();
  return InsuranceTypeMaster.find(activeOnly ? { active: true } : {}).sort({ sortOrder: 1, name: 1 }).lean();
};

/** The master type (and sub-type) of a policy from what was read or entered. */
export const matchInsuranceType = async (input: { formType?: string | null; details?: Record<string, unknown> | null; printed?: string | null }, types?: IInsuranceTypeMaster[]): Promise<TypeMatch> => {
  const all = types ?? (await listTypes());
  const details = input.details ?? {};
  const category = norm(String(details.policy_category ?? ''));
  const printed = norm(input.printed);
  let type: IInsuranceTypeMaster | undefined;
  const reasons: string[] = [];
  let confidence: Confidence | null = null;
  // Types built on the Other form are recognised by their category.
  if (input.formType === 'Other' && category) {
    type = all.find((t) => t.category && [t.category, t.name, ...t.aliases].some((a) => norm(a) === category));
    if (type) {
      reasons.push(`Category "${details.policy_category}" is ${type.name}.`);
      confidence = 'High';
    }
  }
  if (!type && input.formType) {
    type = all.find((t) => t.code === input.formType);
    if (type) {
      reasons.push(`Detected type: ${type.name}.`);
      confidence = 'High';
    }
  }
  if (!type && printed) {
    type = all.find((t) => [t.name, ...t.aliases].some((a) => norm(a) && printed.includes(norm(a))));
    if (type) {
      reasons.push(`The printed product mentions "${type.name}".`);
      confidence = 'Medium';
    }
  }
  if (!type) return { typeCode: null, typeName: null, formType: null, subTypeField: null, subTypeCode: null, subTypeName: null, confidence: null, reasons: [] };
  let subTypeCode: string | null = null;
  let subTypeName: string | null = null;
  if (type.subTypeField) {
    const value = norm(String(details[type.subTypeField] ?? ''));
    const sub = value ? type.subTypes.find((s) => [s.code, s.name, ...s.aliases].some((a) => norm(a) === value)) : undefined;
    if (sub) {
      subTypeCode = sub.code;
      subTypeName = sub.name;
      reasons.push(`Sub-type: ${sub.name}.`);
    }
  }
  return { typeCode: type.code, typeName: type.name, formType: type.formType, subTypeField: type.subTypeField, subTypeCode, subTypeName, confidence, reasons };
};
