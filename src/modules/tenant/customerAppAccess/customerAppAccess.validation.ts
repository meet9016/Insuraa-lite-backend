/** Request schemas for staff management of customers' app access. */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { CUSTOMER_LANGUAGES } from '../../platform/customerAccounts/customerAccount.model.js';

export const customerParams = z.object({ id: objectId });
export const invitationParams = z.object({ id: objectId, invitationId: objectId });
/** Email only for now (no SMS provider yet). The staff member chooses the invitation language (default English). */
export const inviteSchema = z.object({ channel: z.literal('email').default('email'), language: z.enum(CUSTOMER_LANGUAGES).default('en') }).strict();
export const revokeAccessSchema = z.object({ reason: z.string().trim().max(300).optional() }).strict();
export type InviteInput = z.infer<typeof inviteSchema>;
