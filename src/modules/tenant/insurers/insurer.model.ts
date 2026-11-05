/**
 * Each company's own list of insurance companies and their plans (tenant business data, in the
 * company's own database like customers and policies).
 *
 * - InsuranceCompany: e.g. "Care Health Insurance Ltd". CompanyPlan: a plan of ONE company
 *   (e.g. "Care Supreme"). The policy form selects a company, then one of its plans.
 * - `key` is the name in a comparable form (insurerKey/planKey): lower case, punctuation and common
 *   words like "Ltd" / "Company" removed. It is unique per company (no duplicates such as "Care Health
 *   Insurance" and "CARE HEALTH INSURANCE LTD.") and is what extracted names are matched on.
 * Records are added by a user (Settings, or "Add" in the policy form) or when a policy is saved with
 * an insurance company / plan read from its PDF that is not in the list yet (insurer.lookup.ts).
 *
 * Company master (Phase 3): catalogInsurerId links the entry to ONE legal insurer of the platform
 * catalogue (platform/masters), which gives its legal name, group (e.g. HDFC) and category. Several
 * entries can never link to the same catalogue insurer (unique, sparse) and two entries linked to
 * different legal insurers are never merged. aliases: other names this company has used for it.
 * active=false hides it from new policies (old policies keep it). source: how it was added.
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export interface IInsuranceCompany {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  name: string;
  key: string;
  catalogInsurerId?: Types.ObjectId | null;
  aliases: string[];
  active: boolean;
  source: 'manual' | 'pdf' | 'catalog';
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface ICompanyPlan {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  companyId: Types.ObjectId;
  name: string;
  key: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

// Words that don't tell insurers apart: "ICICI Lombard General Insurance Co. Ltd." -> "icici lombard",
// "Niva Bupa Health Ins.Co Ltd." -> "niva bupa health". "Life" and "Health" are kept: they do
// (SBI Life vs SBI General -> "sbi life" vs "sbi").
const COMPANY_WORDS = /\b(the|limited|ltd|pvt|private|co|company|corporation|corp|india|of|and|insurance|insurer|ins|assurance|general|gic)\b/g;
const PLAN_WORDS = /\b(the|plan|policy)\b/g;

const comparable = (name: string, words: RegExp) =>
  name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(words, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Comparable form of an insurance company name ("Care Health Insurance Ltd." -> "care health"). */
export const insurerKey = (name: string) => comparable(name, COMPANY_WORDS) || name.toLowerCase().trim();
/** Comparable form of a plan name. */
export const planKey = (name: string) => comparable(name, PLAN_WORDS) || name.toLowerCase().trim();

export const insuranceCompanySchema = new Schema<IInsuranceCompany>(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 120 },
    key: { type: String, required: true },
    catalogInsurerId: { type: Schema.Types.ObjectId, default: null },
    aliases: { type: [{ type: String, trim: true, maxlength: 160 }], default: [] },
    active: { type: Boolean, default: true },
    source: { type: String, enum: ['manual', 'pdf', 'catalog'], default: 'manual' },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
insuranceCompanySchema.plugin(tenantScopePlugin);
insuranceCompanySchema.index({ tenantId: 1, key: 1 }, { unique: true });
// One entry per legal insurer of the catalogue.
insuranceCompanySchema.index({ tenantId: 1, catalogInsurerId: 1 }, { unique: true, partialFilterExpression: { catalogInsurerId: { $type: 'objectId' } } });

export const companyPlanSchema = new Schema<ICompanyPlan>(
  {
    companyId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 120 },
    key: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
companyPlanSchema.plugin(tenantScopePlugin);
companyPlanSchema.index({ tenantId: 1, companyId: 1, key: 1 }, { unique: true });
