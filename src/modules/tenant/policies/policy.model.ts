/**
 * Policy schema (tenant business data): an insurance policy a customer holds, recorded by the
 * organization (an agency/broker). Policy numbers are unique within the organization.
 *
 * Amounts are integers in paise. Status changes go through policy.service.ts, which checks the
 * allowed transitions and required fields; the stored `status` is never trusted on its own:
 * policy.service.ts reports an Active policy past its end date as Expired. Every change is
 * appended to `history` (who, when, what). Registered per tenant connection (core/db/tenantModels.ts).
 *
 * Policy form fields (FRD 8.2), all optional so older policies stay valid:
 *   insuranceCompanyId / companyPlanId  the company's own insurer and plan records (insurer.model.ts);
 *                                       `insurer` / `planName` keep their names as shown
 *   premiumFrequency = Payment Mode, premiumPaise = Total Premium, sumInsuredPaise = Sum Assured
 *   planType, policyTermYears, premiumTermYears (Life), loginDate, premiumEndDate (Life),
 *   maturityAmountPaise, netPremiumPaise (before tax, add-ons included) = basePremiumPaise (the plan's
 *   own premium) + addonPremiumPaise (add-ons / riders / optional covers), odPremiumPaise / tpPremiumPaise (Motor),
 *   customerPaymentPrinted (the payment method as printed, e.g. "IPG"),
 *   gstPaise, gstPercent, stampDutyPaise, customerPaymentMode (how the customer paid: Cash/Online/Cheque/ECS)
 *   issueDate      the printed date of issue
 *   insuredPersons the people covered (name, gender, date of birth, age, relationship)
 *   addons         add-ons / riders opted (name, premium when printed)
 *   nominee, intermediary (agent / broker: name, code, phone), tpaName  as printed
 *   referenceBy, commissionPercent      the agency's own details (entered by hand)
 *   details        type-specific values (Life: life assured; Health: cover type, insured members;
 *                  Motor: vehicle; other types: category and extra details)
 *   documents      attached policy PDFs (files in the document store, policyDocuments.ts)
 *   source         the AI extraction job the policy was created from (one policy per job)
 *   imdName        the insurer's IMD (intermediary) name as printed
 *   agentId        the company's own agent the policy is assigned to (a member with the agent role);
 *                  set only through PolicyService.assignAgent (checked, recorded in history). Agents
 *                  see only policies with their own id here (policyAccess.ts).
 *   familyGroupId  the family group the policy belongs to (familyGroups module)
 */
import { Schema, Types } from 'mongoose';
import { DriveSync, driveSyncSchema, locationSchema } from '../../platform/storage/googleDrive/storageSchemas.js';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export const POLICY_TYPES = ['Health', 'Life', 'Motor', 'Home', 'Travel', 'Commercial', 'Other'] as const;
export const POLICY_STATUSES = ['Draft', 'Active', 'Lapsed', 'Cancelled', 'Expired'] as const;
export const PREMIUM_FREQUENCIES = ['Monthly', 'Quarterly', 'HalfYearly', 'Yearly', 'Single'] as const;
/** Fresh = new policy, Renewal = renewed with the same insurer, Port = moved from another insurer (portability). */
export const PLAN_TYPES = ['Fresh', 'Renewal', 'Port'] as const;
export const CUSTOMER_PAYMENT_MODES = ['Cash', 'Online', 'Cheque', 'ECS'] as const;
export const GENDERS = ['Male', 'Female', 'Other'] as const;

export interface InsuredPerson {
  name: string;
  gender?: (typeof GENDERS)[number] | null;
  dateOfBirth?: Date | null;
  age?: number | null;
  relationship?: string | null;
}
export interface PolicyAddon {
  name: string;
  premiumPaise?: number | null;
}

export interface PolicyDocument {
  documentId: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  pages: number | null;
  uploadedAt: Date;
  uploadedBy: Types.ObjectId;
  /** Absent = the server's document store; google_drive = the agency's Google Drive (platform/storage). */
  location?: { provider: 'local' | 'google_drive'; accountId?: Types.ObjectId | null; fileId?: string | null; folderId?: string | null; md5?: string | null; missingSince?: Date | null; missingReason?: 'trashed' | 'deleted' | 'changed' | null } | null;
  driveSync?: DriveSync | null;
}
export type PolicyStatus = (typeof POLICY_STATUSES)[number];

export interface HistoryEntry {
  at: Date;
  by: Types.ObjectId;
  action: string;
  from?: string | null;
  to?: string | null;
  /** 'updated': what each changed field was and became, as text. */
  changes?: { field: string; from?: string | null; to?: string | null }[];
}

export interface IPolicy {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  policyNumber: string;
  customerId: Types.ObjectId;
  type: (typeof POLICY_TYPES)[number];
  /** Insurance Type Master code (policyTypes.ts); the form type stays in `type`. */
  insuranceTypeCode?: string | null;
  insurer: string;
  planName?: string;
  sumInsuredPaise: number;
  premiumPaise: number;
  premiumFrequency: (typeof PREMIUM_FREQUENCIES)[number];
  startDate: Date;
  endDate: Date;
  status: PolicyStatus;
  notes?: string;
  insuranceCompanyId?: Types.ObjectId | null;
  companyPlanId?: Types.ObjectId | null;
  planType?: (typeof PLAN_TYPES)[number] | null;
  policyTermYears?: number | null;
  premiumTermYears?: number | null;
  loginDate?: Date | null;
  premiumEndDate?: Date | null;
  maturityAmountPaise?: number | null;
  netPremiumPaise?: number | null;
  odPremiumPaise?: number | null;
  tpPremiumPaise?: number | null;
  addonPremiumPaise?: number | null;
  basePremiumPaise?: number | null;
  gstPaise?: number | null;
  gstPercent?: number | null;
  stampDutyPaise?: number | null;
  customerPaymentMode?: (typeof CUSTOMER_PAYMENT_MODES)[number] | null;
  customerPaymentPrinted?: string | null;
  issueDate?: Date | null;
  insuredPersons?: InsuredPerson[];
  addons?: PolicyAddon[];
  nominee?: { name?: string | null; relationship?: string | null; dateOfBirth?: Date | null } | null;
  intermediary?: { name?: string | null; code?: string | null; phone?: string | null } | null;
  tpaName?: string | null;
  imdName?: string | null;
  agentId?: Types.ObjectId | null;
  familyGroupId?: Types.ObjectId | null;
  /** Not Life: the total premium is paid in instalments, by premiumFrequency (set by the user, never assumed). */
  payInInstalments?: boolean;
  referenceBy?: string | null;
  commissionPercent?: number | null;
  details?: Record<string, string | number> | null;
  documents?: PolicyDocument[];
  source?: { extractionJobId?: Types.ObjectId | null } | null;
  createdBy: Types.ObjectId;
  updatedBy: Types.ObjectId;
  history: HistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

export const historyEntrySchema = new Schema<HistoryEntry>(
  {
    at: { type: Date, required: true },
    by: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, required: true, maxlength: 40 },
    from: { type: String, default: null },
    to: { type: String, default: null },
    changes: {
      type: [{ field: { type: String, required: true, maxlength: 60 }, from: { type: String, default: null }, to: { type: String, default: null }, _id: false }],
      default: undefined,
    },
  },
  { _id: false }
);

export const policySchema = new Schema<IPolicy>(
  {
    policyNumber: { type: String, required: true, trim: true, uppercase: true, maxlength: 50, immutable: true },
    customerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    type: { type: String, enum: POLICY_TYPES, required: true },
    insuranceTypeCode: { type: String, trim: true, maxlength: 40, default: null },
    insurer: { type: String, required: true, trim: true, maxlength: 120 },
    planName: { type: String, trim: true, maxlength: 120 },
    sumInsuredPaise: { type: Number, required: true, min: 0 },
    premiumPaise: { type: Number, required: true, min: 0 },
    premiumFrequency: { type: String, enum: PREMIUM_FREQUENCIES, default: 'Yearly' },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    status: { type: String, enum: POLICY_STATUSES, default: 'Draft' },
    notes: { type: String, trim: true, maxlength: 2000 },
    insuranceCompanyId: { type: Schema.Types.ObjectId, default: null },
    companyPlanId: { type: Schema.Types.ObjectId, default: null },
    planType: { type: String, enum: [...PLAN_TYPES, null], default: null },
    policyTermYears: { type: Number, min: 1, max: 100, default: null },
    premiumTermYears: { type: Number, min: 1, max: 100, default: null },
    loginDate: { type: Date, default: null },
    premiumEndDate: { type: Date, default: null },
    maturityAmountPaise: { type: Number, min: 0, default: null },
    netPremiumPaise: { type: Number, min: 0, default: null },
    odPremiumPaise: { type: Number, min: 0, default: null },
    tpPremiumPaise: { type: Number, min: 0, default: null },
    addonPremiumPaise: { type: Number, min: 0, default: null },
    basePremiumPaise: { type: Number, min: 0, default: null },
    gstPaise: { type: Number, min: 0, default: null },
    gstPercent: { type: Number, min: 0, max: 100, default: null },
    stampDutyPaise: { type: Number, min: 0, default: null },
    customerPaymentMode: { type: String, enum: [...CUSTOMER_PAYMENT_MODES, null], default: null },
    customerPaymentPrinted: { type: String, trim: true, maxlength: 60, default: null },
    issueDate: { type: Date, default: null },
    insuredPersons: {
      type: [
        {
          name: { type: String, required: true, trim: true, maxlength: 120 },
          gender: { type: String, enum: [...GENDERS, null], default: null },
          dateOfBirth: { type: Date, default: null },
          age: { type: Number, min: 0, max: 120, default: null },
          relationship: { type: String, trim: true, maxlength: 60, default: null },
          _id: false,
        },
      ],
      default: undefined,
    },
    addons: {
      type: [{ name: { type: String, required: true, trim: true, maxlength: 120 }, premiumPaise: { type: Number, min: 0, default: null }, _id: false }],
      default: undefined,
    },
    nominee: { name: { type: String, trim: true, maxlength: 120, default: null }, relationship: { type: String, trim: true, maxlength: 60, default: null }, dateOfBirth: { type: Date, default: null } },
    intermediary: { name: { type: String, trim: true, maxlength: 120, default: null }, code: { type: String, trim: true, maxlength: 60, default: null }, phone: { type: String, trim: true, maxlength: 30, default: null } },
    tpaName: { type: String, trim: true, maxlength: 120, default: null },
    imdName: { type: String, trim: true, maxlength: 120, default: null },
    agentId: { type: Schema.Types.ObjectId, default: null },
    familyGroupId: { type: Schema.Types.ObjectId, default: null },
    payInInstalments: { type: Boolean, default: false },
    referenceBy: { type: String, trim: true, maxlength: 120, default: null },
    commissionPercent: { type: Number, min: 0, max: 100, default: null },
    details: { type: Schema.Types.Mixed, default: null },
    documents: {
      type: [
        {
          documentId: { type: String, required: true, match: /^[a-f0-9]{32}$/ },
          fileName: { type: String, required: true, maxlength: 200 },
          sizeBytes: { type: Number, required: true, min: 0 },
          sha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
          pages: { type: Number, default: null },
          uploadedAt: { type: Date, required: true },
          uploadedBy: { type: Schema.Types.ObjectId, required: true },
          location: { type: locationSchema, default: undefined },
          driveSync: { type: driveSyncSchema, default: undefined },
          _id: false,
        },
      ],
      default: [],
    },
    source: { extractionJobId: { type: Schema.Types.ObjectId, default: null } },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    updatedBy: { type: Schema.Types.ObjectId, required: true },
    history: { type: [historyEntrySchema], default: [] },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

policySchema.plugin(tenantScopePlugin);
policySchema.index({ tenantId: 1, policyNumber: 1 }, { unique: true });
policySchema.index({ tenantId: 1, customerId: 1, createdAt: -1 });
policySchema.index({ tenantId: 1, status: 1, endDate: 1 });
policySchema.index({ tenantId: 1, insuranceTypeCode: 1 });
policySchema.index({ tenantId: 1, insuranceCompanyId: 1 });
// An agent's own policies (their list, counts and the policy scope of follow-ups and commissions).
policySchema.index({ tenantId: 1, agentId: 1, createdAt: -1 });
// Google Drive copy job: policies with a document waiting for a copy.
// The Drive change feed finds a document by its Drive file id (platform/storage/driveChanges.ts).
policySchema.index({ tenantId: 1, 'documents.location.fileId': 1 }, { partialFilterExpression: { 'documents.location.fileId': { $type: 'string' } } });
policySchema.index({ tenantId: 1, 'documents.driveSync.state': 1 }, { partialFilterExpression: { 'documents.driveSync.state': { $exists: true } } });
policySchema.index({ tenantId: 1, familyGroupId: 1 }, { partialFilterExpression: { familyGroupId: { $type: 'objectId' } } });
// One policy per AI extraction: a double click or a retried request can't create a second one.
policySchema.index({ tenantId: 1, 'source.extractionJobId': 1 }, { unique: true, partialFilterExpression: { 'source.extractionJobId': { $type: 'objectId' } } });
