/**
 * Platform master data (platform database, shared by every company, edited only by a Super Admin):
 *
 * InsurerGroup     a brand / group, e.g. "HDFC" (no policies refer to it directly).
 * CatalogInsurer   one LEGAL insurer, e.g. "HDFC Life Insurance Company Limited" (Life) and
 *                  "HDFC ERGO General Insurance Company Limited" (General): separate records, both
 *                  in the HDFC group. aliases are other printed names ("HDFC Standard Life", ...).
 *                  keys: the comparable form of the display name, legal name and every alias
 *                  (insurerKey), derived on save; a key belongs to ONE insurer (unique index), so
 *                  two legal insurers can never share a name.
 * InsuranceTypeMaster  an insurance type ("Health Insurance") with its sub-types. formType is the
 *                  policy form / policy.type it uses (Health, Life, Motor, Home, Travel, Commercial,
 *                  Other); subTypeField the policy detail that holds the sub-type (e.g. Health:
 *                  details.health_cover_type, whose stored values are the sub-type codes, so existing
 *                  policies keep their values). Types built on the "Other" form (e.g. Personal
 *                  Accident) are recognised by their category (details.policy_category).
 *
 * Companies never write here: names a company adds itself stay in its own insurer list (tenant
 * InsuranceCompany), linked to a catalogue insurer when one matches (catalogInsurerId).
 * source: 'system' (built-in defaults, masters.seed.ts) or 'superadmin'.
 */
import { Schema, model, Model, Types } from 'mongoose';
import { insurerKey } from '../../tenant/insurers/insurer.model.js';

export const INSURER_CATEGORIES = ['Life', 'General', 'Health', 'Reinsurance'] as const;
export type InsurerCategory = (typeof INSURER_CATEGORIES)[number];
export const FORM_TYPES = ['Health', 'Life', 'Motor', 'Home', 'Travel', 'Commercial', 'Other'] as const;
export const MASTER_SOURCES = ['system', 'superadmin'] as const;

/**
 * The policy detail that stores a type's sub-type is fixed by its policy form, so it is derived,
 * never typed in. Other form: the catch-all type (no category) keeps its sub-type in policy_category;
 * a type identified BY a category (e.g. Personal Accident) uses policy_category for that, so it has
 * no sub-type field. Travel, Home and Commercial forms have no sub-type field.
 */
const FORM_SUBTYPE_FIELD: Record<(typeof FORM_TYPES)[number], string | null> = {
  Health: 'health_cover_type',
  Motor: 'vehicle_category',
  Life: 'life_plan_category',
  Home: null,
  Travel: null,
  Commercial: null,
  Other: 'policy_category',
};
export const subTypeFieldFor = (formType: (typeof FORM_TYPES)[number], category?: string | null): string | null =>
  formType === 'Other' && category ? null : FORM_SUBTYPE_FIELD[formType];

export interface IInsurerGroup {
  _id: Types.ObjectId;
  code: string;
  name: string;
  active: boolean;
  source: (typeof MASTER_SOURCES)[number];
  createdAt: Date;
  updatedAt: Date;
}

export interface ICatalogInsurer {
  _id: Types.ObjectId;
  code: string;
  displayName: string;
  legalName: string;
  groupId: Types.ObjectId | null;
  category: InsurerCategory;
  active: boolean;
  aliases: string[];
  keys: string[];
  source: (typeof MASTER_SOURCES)[number];
  createdAt: Date;
  updatedAt: Date;
}

export interface ISubType {
  code: string;
  name: string;
  aliases: string[];
  active: boolean;
}

export interface IInsuranceTypeMaster {
  _id: Types.ObjectId;
  code: string;
  name: string;
  description: string | null;
  formType: (typeof FORM_TYPES)[number];
  /** For types on the Other form: the policy_category value that identifies them. */
  category: string | null;
  subTypeField: string | null;
  aliases: string[];
  active: boolean;
  sortOrder: number;
  subTypes: ISubType[];
  source: (typeof MASTER_SOURCES)[number];
  createdAt: Date;
  updatedAt: Date;
}

const code = { type: String, required: true, trim: true, match: /^[A-Za-z0-9_-]{2,40}$/ };

const groupSchema = new Schema<IInsurerGroup>(
  {
    code: { ...code, unique: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    active: { type: Boolean, default: true },
    source: { type: String, enum: MASTER_SOURCES, default: 'superadmin' },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

const insurerSchema = new Schema<ICatalogInsurer>(
  {
    code: { ...code, unique: true },
    displayName: { type: String, required: true, trim: true, maxlength: 120 },
    legalName: { type: String, required: true, trim: true, maxlength: 160 },
    groupId: { type: Schema.Types.ObjectId, ref: 'InsurerGroup', default: null },
    category: { type: String, enum: INSURER_CATEGORIES, required: true },
    active: { type: Boolean, default: true },
    aliases: { type: [{ type: String, trim: true, maxlength: 160 }], default: [] },
    keys: { type: [String], default: [] },
    source: { type: String, enum: MASTER_SOURCES, default: 'superadmin' },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
/** Comparable names too generic to identify an insurer ("Life Insurance Corporation of India" -> "life"). */
const GENERIC_KEYS = new Set(['life', 'health', 'general']);
/** Every comparable name of an insurer (display, legal and aliases). */
export const insurerKeys = (i: Pick<ICatalogInsurer, 'displayName' | 'legalName' | 'aliases'>) =>
  [...new Set([i.displayName, i.legalName, ...(i.aliases ?? [])].map((n) => insurerKey(n)).filter((k) => k && !GENERIC_KEYS.has(k)))];
insurerSchema.pre('validate', function () {
  this.keys = insurerKeys(this);
});
// One insurer per comparable name: two legal insurers can never share a name or alias.
insurerSchema.index({ keys: 1 }, { unique: true });
insurerSchema.index({ groupId: 1 });

const subTypeSchema = new Schema<ISubType>(
  {
    code: { type: String, required: true, trim: true, maxlength: 60 },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    aliases: { type: [{ type: String, trim: true, maxlength: 80 }], default: [] },
    active: { type: Boolean, default: true },
  },
  { _id: false }
);

const typeSchema = new Schema<IInsuranceTypeMaster>(
  {
    code: { ...code, unique: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 300, default: null },
    formType: { type: String, enum: FORM_TYPES, required: true },
    category: { type: String, trim: true, maxlength: 60, default: null },
    subTypeField: { type: String, trim: true, maxlength: 60, default: null },
    aliases: { type: [{ type: String, trim: true, maxlength: 80 }], default: [] },
    active: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 100 },
    subTypes: { type: [subTypeSchema], default: [] },
    source: { type: String, enum: MASTER_SOURCES, default: 'superadmin' },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

export const InsurerGroup: Model<IInsurerGroup> = model<IInsurerGroup>('InsurerGroup', groupSchema);
export const CatalogInsurer: Model<ICatalogInsurer> = model<ICatalogInsurer>('CatalogInsurer', insurerSchema);
export const InsuranceTypeMaster: Model<IInsuranceTypeMaster> = model<IInsuranceTypeMaster>('InsuranceTypeMaster', typeSchema);
