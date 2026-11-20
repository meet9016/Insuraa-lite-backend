/**
 * Requests customers send to their agency from the Insuraa Customer app (Phases 5 and 7) — tenant data.
 *
 * CustomerRequest         a proposed change the agency reviews: profile/contact update, add a family
 *                         member, remove one, correct a relationship. Nothing changes in the agency's
 *                         records until a staff member approves it (customerRequests.service.ts applies it
 *                         with the existing Customer / FamilyGroup rules). One pending request per subject
 *                         (dedupeKey, partial unique index).
 * ClaimAssistanceRequest  a customer asking the agency for help with a claim on one of their policies.
 *                         Separate from Claim (the claim recorded with the insurer, read-only to customers):
 *                         staff may record a real Claim with the existing claims module and link it.
 * CustomerNotification    in-app notification of one customer (Phase 6); text is localized in the app
 *                         from `type` + `params`; dedupeKey prevents duplicates (reminders).
 */
import { Schema, Types } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

interface Actor {
  kind: 'customer' | 'staff' | 'system';
  id?: Types.ObjectId | null;
  name: string;
}
const actorSchema = new Schema<Actor>({ kind: { type: String, enum: ['customer', 'staff', 'system'], required: true }, id: { type: Schema.Types.ObjectId, default: null }, name: { type: String, required: true, maxlength: 120 } }, { _id: false });

// ---------- CustomerRequest ----------

export const CUSTOMER_REQUEST_TYPES = ['profile_update', 'family_add', 'family_remove', 'relationship_correction'] as const;
export type CustomerRequestType = (typeof CUSTOMER_REQUEST_TYPES)[number];
export const CUSTOMER_REQUEST_STATUSES = ['Pending', 'Approved', 'Rejected', 'Cancelled'] as const;
export type CustomerRequestStatus = (typeof CUSTOMER_REQUEST_STATUSES)[number];

export interface ICustomerRequest {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  customerId: Types.ObjectId;
  type: CustomerRequestType;
  familyGroupId?: Types.ObjectId | null;
  memberId?: Types.ObjectId | null;
  /** The proposed values (validated per type by customerRequests.validation.ts). */
  payload: Record<string, unknown>;
  /** What the record looked like when the request was made (shown to staff next to the proposal). */
  current?: Record<string, unknown> | null;
  note?: string | null;
  dedupeKey: string;
  status: CustomerRequestStatus;
  decision?: { by: Actor; at: Date; reason?: string | null } | null;
  history: { at: Date; actor: Actor; to: CustomerRequestStatus; note?: string | null }[];
  createdAt: Date;
  updatedAt: Date;
}

export const customerRequestSchema = new Schema<ICustomerRequest>(
  {
    customerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    type: { type: String, enum: CUSTOMER_REQUEST_TYPES, required: true, immutable: true },
    familyGroupId: { type: Schema.Types.ObjectId, default: null },
    memberId: { type: Schema.Types.ObjectId, default: null },
    payload: { type: Schema.Types.Mixed, required: true },
    current: { type: Schema.Types.Mixed, default: null },
    note: { type: String, trim: true, maxlength: 500, default: null },
    dedupeKey: { type: String, required: true, maxlength: 120 },
    status: { type: String, enum: CUSTOMER_REQUEST_STATUSES, default: 'Pending' },
    decision: { by: actorSchema, at: Date, reason: { type: String, maxlength: 500, default: null } },
    history: { type: [{ at: Date, actor: actorSchema, to: { type: String, enum: CUSTOMER_REQUEST_STATUSES }, note: { type: String, maxlength: 500, default: null }, _id: false }], default: [] },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
customerRequestSchema.plugin(tenantScopePlugin);
customerRequestSchema.index({ tenantId: 1, customerId: 1, createdAt: -1 });
customerRequestSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
customerRequestSchema.index({ tenantId: 1, customerId: 1, dedupeKey: 1 }, { unique: true, partialFilterExpression: { status: 'Pending' } });

// ---------- ClaimAssistanceRequest ----------

export const CLAIM_ASSIST_TYPES = ['hospitalisation', 'accident', 'vehicle_damage', 'theft', 'death', 'travel', 'property', 'other'] as const;
export const CLAIM_ASSIST_STATUSES = ['Submitted', 'InReview', 'InfoRequested', 'ClaimRegistered', 'Closed', 'Cancelled'] as const;
export type ClaimAssistStatus = (typeof CLAIM_ASSIST_STATUSES)[number];

export interface ClaimAssistAttachment {
  documentId: Types.ObjectId;
  versionNo: number;
  grantId: Types.ObjectId;
  name: string;
}

export interface IClaimAssistanceRequest {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  reference: string;
  customerId: Types.ObjectId;
  policyId: Types.ObjectId;
  claimType: (typeof CLAIM_ASSIST_TYPES)[number];
  incidentDate: Date;
  description: string;
  estimatedAmountPaise?: number | null;
  status: ClaimAssistStatus;
  assignedAgentId?: Types.ObjectId | null;
  linkedClaimId?: Types.ObjectId | null;
  messages: { _id: Types.ObjectId; at: Date; from: Actor; text: string; attachments: ClaimAssistAttachment[]; requestsInfo: boolean }[];
  history: { at: Date; actor: Actor; to: ClaimAssistStatus; note?: string | null }[];
  createdAt: Date;
  updatedAt: Date;
}

const attachmentSchema = new Schema<ClaimAssistAttachment>({ documentId: { type: Schema.Types.ObjectId, required: true }, versionNo: { type: Number, required: true }, grantId: { type: Schema.Types.ObjectId, required: true }, name: { type: String, required: true, maxlength: 120 } }, { _id: false });

export const claimAssistanceSchema = new Schema<IClaimAssistanceRequest>(
  {
    reference: { type: String, required: true, immutable: true, match: /^CA-\d{8}-[0-9A-F]{6}$/ },
    customerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    policyId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    claimType: { type: String, enum: CLAIM_ASSIST_TYPES, required: true },
    incidentDate: { type: Date, required: true },
    description: { type: String, required: true, trim: true, maxlength: 4000 },
    estimatedAmountPaise: { type: Number, min: 0, default: null },
    status: { type: String, enum: CLAIM_ASSIST_STATUSES, default: 'Submitted' },
    assignedAgentId: { type: Schema.Types.ObjectId, default: null },
    linkedClaimId: { type: Schema.Types.ObjectId, default: null },
    messages: {
      type: [{ at: { type: Date, required: true }, from: { type: actorSchema, required: true }, text: { type: String, trim: true, maxlength: 2000, default: '' }, attachments: { type: [attachmentSchema], default: [] }, requestsInfo: { type: Boolean, default: false } }],
      default: [],
    },
    history: { type: [{ at: Date, actor: actorSchema, to: { type: String, enum: CLAIM_ASSIST_STATUSES }, note: { type: String, maxlength: 500, default: null }, _id: false }], default: [] },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);
claimAssistanceSchema.plugin(tenantScopePlugin);
claimAssistanceSchema.index({ tenantId: 1, reference: 1 }, { unique: true });
claimAssistanceSchema.index({ tenantId: 1, customerId: 1, createdAt: -1 });
claimAssistanceSchema.index({ tenantId: 1, status: 1, createdAt: -1 });

// ---------- CustomerNotification ----------

export const NOTIFICATION_TYPES = [
  'renewal_due',
  'policy_expired',
  'document_expiring',
  'document_request',
  'document_request_cancelled',
  'document_request_fulfilled',
  'customer_request_approved',
  'customer_request_rejected',
  'claim_assist_update',
  'claim_assist_message',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
/** Preference group of each type (customer notification preferences). */
export const NOTIFICATION_CATEGORY: Record<NotificationType, 'renewals' | 'documents' | 'requests' | 'claims'> = {
  renewal_due: 'renewals',
  policy_expired: 'renewals',
  document_expiring: 'documents',
  document_request: 'documents',
  document_request_cancelled: 'documents',
  document_request_fulfilled: 'documents',
  customer_request_approved: 'requests',
  customer_request_rejected: 'requests',
  claim_assist_update: 'claims',
  claim_assist_message: 'claims',
};

export interface ICustomerNotification {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  customerId: Types.ObjectId;
  type: NotificationType;
  /** Non-sensitive values for the localized text (no document contents, numbers or amounts). */
  params: Record<string, string | number>;
  entity?: { kind: 'policy' | 'document' | 'document_request' | 'customer_request' | 'claim_assistance'; id: Types.ObjectId } | null;
  dedupeKey?: string | null;
  readAt?: Date | null;
  createdAt: Date;
}

export const customerNotificationSchema = new Schema<ICustomerNotification>(
  {
    customerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    type: { type: String, enum: NOTIFICATION_TYPES, required: true },
    params: { type: Schema.Types.Mixed, default: {} },
    entity: { kind: { type: String, enum: ['policy', 'document', 'document_request', 'customer_request', 'claim_assistance'] }, id: Schema.Types.ObjectId },
    dedupeKey: { type: String, default: null, maxlength: 160 },
    readAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, toJSON: { versionKey: false } }
);
customerNotificationSchema.plugin(tenantScopePlugin);
customerNotificationSchema.index({ tenantId: 1, customerId: 1, createdAt: -1 });
customerNotificationSchema.index({ tenantId: 1, customerId: 1, readAt: 1 });
customerNotificationSchema.index({ tenantId: 1, customerId: 1, dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
// Old notifications disappear after 180 days (TTL index; the tenantId-first rule is for query indexes).
customerNotificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });
