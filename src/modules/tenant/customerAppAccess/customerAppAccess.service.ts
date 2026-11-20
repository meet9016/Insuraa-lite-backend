/**
 * Staff side of the Insuraa Customer app (business web app → customer page → "App access").
 *
 * - status: whether the customer's record is linked to an app account, and its recent invitations.
 * - invite: email invitation to the record's full email (CustomerInvitationService.create).
 * - revoke an invitation; revoke the customer's app access (their link to THIS agency only; their
 *   account and other agencies are untouched; takes effect on their next request).
 * Agents only for customers they can see (assertCustomerAccess; staff context, never a customer one).
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { assertCustomerAccess } from '../customers/customerAccess.js';
import * as CustomerInvitationService from '../../platform/customerAccounts/customerInvitation.service.js';
import * as CustomerLinkService from '../../platform/customerAccounts/customerLink.service.js';
import { emailHint } from '../../platform/customerAccounts/customerSecrets.js';
import { InviteInput } from './customerAppAccess.validation.js';

const loadCustomer = async (id: string) => {
  await assertCustomerAccess(id);
  const customer = await tenantModels().Customer.findById(id).select('name email').lean();
  if (!customer) throw ApiError.notFound('Customer not found');
  return customer;
};

export const status = async (id: string) => {
  const customer = await loadCustomer(id);
  const tenantId = getTenantId()!;
  const [link, invitations] = await Promise.all([CustomerLinkService.activeFor(tenantId, customer._id), CustomerInvitationService.listForCustomer(tenantId, customer._id)]);
  const email = CustomerInvitationService.invitableEmail(customer.email);
  return {
    customerId: customer._id.toString(),
    canInvite: !!email && !link,
    inviteBlockedReason: link ? 'ALREADY_LINKED' : email ? null : 'CUSTOMER_EMAIL_REQUIRED',
    destinationHint: email ? emailHint(email) : null,
    link: link ? { id: link._id.toString(), status: link.status, linkedAt: link.linkedAt, lastUsedAt: link.lastUsedAt ?? null } : null,
    invitations,
  };
};

export const invite = (id: string, input: InviteInput, actorId: Types.ObjectId) => CustomerInvitationService.create(id, { language: input.language }, actorId);

export const revokeInvitation = (id: string, invitationId: string, actorId: Types.ObjectId) => CustomerInvitationService.revoke(getTenantId()!, id, invitationId, actorId);

export const revokeAccess = async (id: string, actorId: Types.ObjectId) => {
  const customer = await loadCustomer(id);
  const tenantId = getTenantId()!;
  const revoked = await CustomerLinkService.revokeForCustomer(tenantId, customer._id, 'STAFF_REVOKED', { kind: 'staff', id: actorId });
  await CustomerInvitationService.revokePendingFor({ tenantId, customerId: customer._id }, actorId);
  if (!revoked) throw ApiError.notFound('This customer does not use the app.');
  return { revoked: true };
};
