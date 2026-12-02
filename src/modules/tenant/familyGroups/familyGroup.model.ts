/**
 * FamilyGroup schema (tenant business data): a household the agency looks after as one (e.g. the
 * Sharma family), with its members and, through policy.familyGroupId, its policies.
 *
 * Membership of a family group is NOT the same as being insured on a policy: a policy's insured
 * persons stay on the policy (policy.insuredPersons), and nothing here changes them. A member may
 * point to an existing customer (customerId); duplicates (same customer, or same name and date of
 * birth) are refused by familyGroup.service.ts. nameKey (lower-case name) keeps group names unique
 * in the organization. The name is the household's own name, typed by the user ("Kapadia's Family"):
 * nothing renames it when customers or policies change.
 *
 * primaryMemberId: the member relationships are counted from (their "Self"); primaryContact* and
 * secondaryMobile are the household's contact details. Members can be people without a customer
 * record (customerId null), e.g. a parent who is only insured on a child's policy.
 *
 * Matching keys (derived on every save, used by familyMatch.service.ts to suggest households):
 * phoneKeys (full 10-digit numbers of the household and its members), last4Keys, emailKeys and
 * nameKeys (normalised member names). Registered per tenant connection (core/db/tenantModels.ts).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';
import { normalizeName, parseEmail, parseMobile } from '../../../core/validation/contact.js';
import { GENDERS } from '../policies/policy.model.js';
import { withAutoCode } from '../codes/codes.js';

/** What ties the members together. Groups made before this field are families. */
export const GROUP_TYPES = ['Family', 'Household', 'Business', 'Other'] as const;

/** Relationship to the household's primary member. Spouse is kept for records made before Husband / Wife. */
export const RELATIONSHIPS = [
  'Self', 'Husband', 'Wife', 'Spouse', 'Son', 'Daughter', 'Father', 'Mother', 'Brother', 'Sister',
  'Father-in-law', 'Mother-in-law', 'Grandfather', 'Grandmother', 'Grandson', 'Granddaughter', 'Other',
] as const;

export interface FamilyMember {
  _id: Types.ObjectId;
  name: string;
  relationship: (typeof RELATIONSHIPS)[number];
  gender?: (typeof GENDERS)[number] | null;
  dateOfBirth?: Date | null;
  mobile?: string | null;
  email?: string | null;
  customerId?: Types.ObjectId | null;
  notes?: string | null;
}

export interface IFamilyGroup {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  /** Group code shown to people (GRP-1001, or typed by staff); unique in the organization. */
  code?: string;
  groupType?: (typeof GROUP_TYPES)[number];
  name: string;
  nameKey: string;
  primaryContactName?: string | null;
  primaryContactMobile?: string | null;
  secondaryMobile?: string | null;
  primaryMemberId?: Types.ObjectId | null;
  email?: string | null;
  address?: string | null;
  description?: string | null;
  members: FamilyMember[];
  /** The agent who owns this family (created it from their portal); null for company families. */
  ownerAgentId?: Types.ObjectId | null;
  phoneKeys: string[];
  last4Keys: string[];
  emailKeys: string[];
  nameKeys: string[];
  createdBy: Types.ObjectId;
  updatedBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const memberSchema = new Schema<FamilyMember>({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  relationship: { type: String, enum: RELATIONSHIPS, required: true },
  gender: { type: String, enum: [...GENDERS, null], default: null },
  dateOfBirth: { type: Date, default: null },
  mobile: { type: String, trim: true, maxlength: 20, default: null },
  email: { type: String, trim: true, lowercase: true, maxlength: 120, default: null },
  customerId: { type: Schema.Types.ObjectId, default: null },
  notes: { type: String, trim: true, maxlength: 500, default: null },
});

export const familyGroupSchema = new Schema<IFamilyGroup>(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    nameKey: { type: String, required: true, maxlength: 120 },
    groupType: { type: String, enum: GROUP_TYPES, default: 'Family' },
    primaryContactName: { type: String, trim: true, maxlength: 120, default: null },
    primaryContactMobile: { type: String, trim: true, maxlength: 20, default: null },
    secondaryMobile: { type: String, trim: true, maxlength: 20, default: null },
    primaryMemberId: { type: Schema.Types.ObjectId, default: null },
    email: { type: String, trim: true, lowercase: true, maxlength: 120, default: null },
    address: { type: String, trim: true, maxlength: 300, default: null },
    description: { type: String, trim: true, maxlength: 1000, default: null },
    members: { type: [memberSchema], default: [] },
    ownerAgentId: { type: Schema.Types.ObjectId, default: null },
    phoneKeys: { type: [String], default: [] },
    last4Keys: { type: [String], default: [] },
    emailKeys: { type: [String], default: [] },
    nameKeys: { type: [String], default: [] },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

familyGroupSchema.plugin(tenantScopePlugin);
withAutoCode(familyGroupSchema, 'group');

/** Recomputes the matching keys from the household's contact details and members. */
export const familyKeys = (g: Pick<IFamilyGroup, 'primaryContactMobile' | 'secondaryMobile' | 'email' | 'members'>) => {
  const mobiles = [g.primaryContactMobile, g.secondaryMobile, ...g.members.map((m) => m.mobile)].map(parseMobile).filter((m) => m && !m.masked);
  const emails = [g.email, ...g.members.map((m) => m.email)].map(parseEmail).filter((e) => e?.email);
  const uniq = (v: (string | null | undefined)[]) => [...new Set(v.filter((x): x is string => !!x))];
  return {
    phoneKeys: uniq(mobiles.map((m) => m!.digits)),
    last4Keys: uniq(mobiles.map((m) => m!.last4)),
    emailKeys: uniq(emails.map((e) => e!.email)),
    nameKeys: uniq(g.members.map((m) => normalizeName(m.name))),
  };
};

familyGroupSchema.pre('validate', function () {
  Object.assign(this, familyKeys(this));
});
// Names are unique per owner (the company, or one agent), so agents never learn of each other's families.
familyGroupSchema.index({ tenantId: 1, ownerAgentId: 1, nameKey: 1 }, { unique: true });
familyGroupSchema.index({ tenantId: 1, 'members.customerId': 1 });
familyGroupSchema.index({ tenantId: 1, phoneKeys: 1 });
familyGroupSchema.index({ tenantId: 1, ownerAgentId: 1 });
familyGroupSchema.index({ tenantId: 1, last4Keys: 1 });
familyGroupSchema.index({ tenantId: 1, emailKeys: 1 });
familyGroupSchema.index({ tenantId: 1, nameKeys: 1 });
