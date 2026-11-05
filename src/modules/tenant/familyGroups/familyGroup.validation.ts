/**
 * Zod schemas for family groups and their members. Relationship must be one of RELATIONSHIPS.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { GENDERS } from '../policies/policy.model.js';
import { RELATIONSHIPS } from './familyGroup.model.js';

const text = (max: number) => z.string().trim().max(max);
/** A mobile number, full or masked as printed on a policy PDF (e.g. XXXXXX5365: at least 4 digits shown). */
const mobile = z
  .string()
  .trim()
  .regex(/^[0-9xX*+\-\s]{6,20}$/, 'Enter a valid mobile number')
  .refine((v) => v.replace(/\D/g, '').length >= 4, 'Enter a valid mobile number');
const email = z.string().trim().email('Enter a valid email').max(120);
const pastDate = z
  .string()
  .date('Use YYYY-MM-DD')
  .refine((d) => d <= new Date().toISOString().slice(0, 10), 'Date of birth is in the future');

export const memberSchema = z
  .object({
    name: text(120).min(1, 'Enter the name'),
    relationship: z.enum(RELATIONSHIPS),
    gender: z.enum(GENDERS).nullable().optional(),
    dateOfBirth: pastDate.nullable().optional(),
    mobile: mobile.or(z.literal('')).nullable().optional(),
    email: email.or(z.literal('')).nullable().optional(),
    customerId: objectId.nullable().optional(),
    notes: text(500).nullable().optional(),
  })
  .strict();

const groupFields = {
  name: text(120).min(2, 'Enter the group name'),
  primaryContactName: text(120).optional(),
  primaryContactMobile: mobile.or(z.literal('')).optional(),
  secondaryMobile: mobile.or(z.literal('')).optional(),
  email: email.or(z.literal('')).optional(),
  address: text(300).optional(),
  description: text(1000).optional(),
};

export const createFamilyGroupSchema = z
  .object({
    ...groupFields,
    members: z.array(memberSchema).max(50).optional(),
    /** Index (in members) of the primary member; defaults to the one marked Self. */
    primaryMemberIndex: z.number().int().min(0).max(49).optional(),
    /** Policies to link to the new group (they must not be in another group already). */
    policyIds: z.array(objectId).max(100).optional(),
  })
  .strict();
export const updateFamilyGroupSchema = z.object(groupFields).partial().strict();
export const assignPolicySchema = z.object({ policyId: objectId }).strict();
export const primaryMemberSchema = z.object({ memberId: objectId }).strict();
/** What is known about a person or a policy being reviewed (all optional; masked values allowed). */
export const suggestionsSchema = z
  .object({
    people: z.array(z.object({ name: text(120).nullable().optional(), relationship: text(60).nullable().optional(), role: z.enum(['policyholder', 'insured', 'nominee']) }).strict()).max(20).optional(),
    mobile: text(30).nullable().optional(),
    email: text(120).nullable().optional(),
    customerIds: z.array(objectId).max(10).optional(),
    policyId: objectId.nullable().optional(),
  })
  .strict();
export const peopleSuggestionsSchema = z.object({ customerIds: z.array(objectId).min(1).max(20) }).strict();
export const ignoreHouseholdSchema = z.object({ key: z.string().regex(/^[a-f0-9]{16}$/), customerIds: z.array(objectId).min(1).max(50) }).strict();
export const listFamilyGroupsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).optional(),
  /** small: 1-2 members; large: 3 or more; nopolicies: no linked policy. */
  size: z.enum(['all', 'small', 'large', 'nopolicies']).default('all'),
  // Column sort (optional; default: name A-Z). members and policies are counts.
  sortBy: z.enum(['name', 'createdAt', 'members', 'policies']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
});

export type MemberInput = z.infer<typeof memberSchema>;
export type FamilyGroupInput = z.infer<typeof createFamilyGroupSchema>;
export type ListFamilyGroupsQuery = z.infer<typeof listFamilyGroupsQuerySchema>;
