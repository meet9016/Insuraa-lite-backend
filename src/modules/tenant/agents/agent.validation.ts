/**
 * Zod schemas for the Agent Master. A login's email, name and password are account fields and
 * can't be set here (the agent manages them; a login is created only by accepting an invitation).
 * firstName / lastName / contactEmail are the agent record's own details.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { parseMobile } from '../../../core/validation/contact.js';
import { EMPLOYMENT_STATUSES } from '../staff/staffProfile.model.js';

/** Empty, or a 10-digit Indian mobile (starts 6-9; +91 / 0 and spaces or dashes allowed), stored as the 10 digits. */
const mobile = z
  .string()
  .trim()
  .transform((v) => (v ? parseMobile(v)?.digits ?? v : ''))
  .refine((v) => v === '' || /^[6-9]\d{9}$/.test(v), 'Enter a valid 10-digit mobile number');
const email = z.string().trim().toLowerCase().email('Enter a valid email').max(120).or(z.literal(''));

const profileFields = {
  firstName: z.string().trim().min(1, 'Enter the first name').max(60),
  lastName: z.string().trim().max(60),
  contactEmail: email,
  pincode: z.string().trim().regex(/^(\d{6})?$/, 'Enter a 6-digit pincode'),
  agentCode: z.string().trim().max(40).regex(/^[A-Za-z0-9/_-]*$/, 'Use letters, digits, / _ or -'),
  workPhone: mobile,
  address: z.string().trim().max(300),
  joiningDate: z.string().date('Use YYYY-MM-DD').or(z.literal('')),
  designation: z.string().trim().max(100),
  branch: z.string().trim().max(100),
  employmentStatus: z.enum(EMPLOYMENT_STATUSES),
  notes: z.string().trim().max(1000),
  /** The agent this one reports to (null: directly under the agency). */
  parentAgentId: objectId.nullable(),
};

export const agentProfileSchema = z.object(profileFields).partial().strict();

export const createAgentSchema = z
  .object({
    ...profileFields,
    lastName: profileFields.lastName.optional(),
    contactEmail: profileFields.contactEmail.optional(),
    pincode: profileFields.pincode.optional(),
    agentCode: profileFields.agentCode.optional(),
    workPhone: profileFields.workPhone.optional(),
    address: profileFields.address.optional(),
    joiningDate: profileFields.joiningDate.optional(),
    designation: profileFields.designation.optional(),
    branch: profileFields.branch.optional(),
    employmentStatus: profileFields.employmentStatus.optional(),
    notes: profileFields.notes.optional(),
    parentAgentId: profileFields.parentAgentId.optional(),
    /** Email a login invitation to contactEmail now. */
    sendInvite: z.boolean().default(false),
  })
  .strict();

export const agentInviteSchema = z.object({ email: z.string().trim().toLowerCase().email('Enter a valid email').max(120).optional() }).strict();

export const agentStatusSchema = z.object({ status: z.enum(['active', 'inactive']) }).strict();

export const listAgentsQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'inactive', 'all']).default('all'),
  /** main: reports to nobody; sub: has a parent agent. */
  kind: z.enum(['all', 'main', 'sub']).default('all'),
  parentId: objectId.optional(),
});

export type AgentProfileInput = z.infer<typeof agentProfileSchema>;
export type CreateAgentInput = z.infer<typeof createAgentSchema>;
export type ListAgentsQuery = z.infer<typeof listAgentsQuerySchema>;
