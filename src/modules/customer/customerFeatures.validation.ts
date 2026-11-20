/**
 * Request schemas of the customer app's Phase 4-7 endpoints (vault, sharing, document requests,
 * customer requests, notifications, claim assistance). All strict: no owner, customer or tenant id is
 * ever accepted from the request.
 */
import { z } from 'zod';
import { objectId } from '../../core/validation/common.js';
import { VAULT_CATEGORIES } from '../tenant/vault/vault.models.js';
import { CLAIM_ASSIST_TYPES } from '../tenant/customerRequests/customerRequests.models.js';
import { RELATIONSHIPS } from '../tenant/familyGroups/familyGroup.model.js';

const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(100).default(30);
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const pastDate = dateOnly.refine((d) => new Date(d).getTime() <= Date.now(), 'The date can’t be in the future');
const text = (max: number) => z.string().trim().max(max);

export const idParams = z.object({ id: objectId }).strict();
export const grantParams = z.object({ grantId: objectId }).strict();

export const listDocumentsQuery = z.object({ category: z.enum(VAULT_CATEGORIES).optional(), q: text(80).optional(), page, limit }).strict();
/** Multipart text fields of an upload (the file itself is `file`). */
export const uploadFields = z
  .object({ name: text(120).optional(), category: z.enum(VAULT_CATEGORIES), expiryDate: dateOnly.optional().or(z.literal('')), notes: text(500).optional(), relatedPolicyId: objectId.optional().or(z.literal('')) })
  .strict();
export const updateDocumentSchema = z
  .object({ name: text(120).min(1).optional(), category: z.enum(VAULT_CATEGORIES).optional(), expiryDate: dateOnly.nullable().optional(), notes: text(500).nullable().optional(), relatedPolicyId: objectId.nullable().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export const contentQuery = z.object({ version: z.coerce.number().int().min(1).optional(), disposition: z.enum(['inline', 'attachment']).default('inline') }).strict();
export const shareSchema = z.object({ userId: objectId, download: z.boolean().default(false), expiresInDays: z.number().int().min(1).max(365).default(30) }).strict();

export const documentRequestsQuery = z.object({ status: z.enum(['open', 'closed']).optional() }).strict();
export const approveDocumentRequestSchema = z.object({ documentId: objectId, download: z.boolean().default(false), accessDays: z.number().int().min(1).max(365).optional() }).strict();
export const rejectSchema = z.object({ reason: text(300).optional() }).strict();

const gender = z.enum(['Male', 'Female', 'Other']);
export const customerRequestSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('profile_update'),
      note: text(500).optional(),
      payload: z
        .object({
          name: text(120).min(2).optional(),
          email: z.string().trim().email().max(120).optional(),
          phone: z.string().trim().regex(/^\+?\d[\d\s-]{6,18}$/, 'Enter a valid mobile number').optional(),
          dateOfBirth: pastDate.optional(),
          gender: gender.optional(),
          address: z.object({ street: text(200).optional(), city: text(80).optional(), state: text(80).optional(), zipCode: z.string().regex(/^\d{6}$/, 'Enter a 6-digit PIN code').optional() }).strict().optional(),
        })
        .strict()
        .refine((p) => Object.keys(p).length > 0, 'Change at least one detail'),
    })
    .strict(),
  z
    .object({
      type: z.literal('family_add'),
      familyGroupId: objectId.optional(),
      note: text(500).optional(),
      payload: z.object({ name: text(120).min(2), relationship: z.enum(RELATIONSHIPS).exclude(['Self']), gender: gender.optional(), dateOfBirth: pastDate.optional() }).strict(),
    })
    .strict(),
  z.object({ type: z.literal('family_remove'), familyGroupId: objectId, memberId: objectId, note: text(500).optional() }).strict(),
  z.object({ type: z.literal('relationship_correction'), familyGroupId: objectId, memberId: objectId, note: text(500).optional(), payload: z.object({ relationship: z.enum(RELATIONSHIPS).exclude(['Self']) }).strict() }).strict(),
]);

export const notificationsQuery = z.object({ unread: z.enum(['true', 'false']).optional(), page, limit }).strict();
export const preferencesSchema = z.object({ push: z.boolean().optional(), renewals: z.boolean().optional(), documents: z.boolean().optional(), requests: z.boolean().optional(), claims: z.boolean().optional() }).strict();
export const deviceSchema = z.object({ platform: z.enum(['android', 'ios']), token: z.string().min(20).max(4096), appVersion: z.string().regex(/^[\w.+-]{1,20}$/).optional() }).strict();

export const createAssistanceSchema = z
  .object({ policyId: objectId, claimType: z.enum(CLAIM_ASSIST_TYPES), incidentDate: pastDate, description: text(4000).min(10, 'Describe what happened (at least 10 characters)'), estimatedAmountPaise: z.number().int().min(0).max(1e13).optional(), documentIds: z.array(objectId).max(10).optional() })
  .strict();
export const replySchema = z.object({ text: text(2000), documentIds: z.array(objectId).max(10).optional() }).strict();

export type ListDocumentsQuery = z.infer<typeof listDocumentsQuery>;
export type ContentQuery = z.infer<typeof contentQuery>;
export type NotificationsQuery = z.infer<typeof notificationsQuery>;
