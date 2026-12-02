/**
 * Tenant business models, registered separately on each database connection.
 *
 * modelsFor(connection) builds (once per connection) the Customer, StaffProfile, Policy, Claim,
 * InsuranceCompany, CompanyPlan, FollowUp, FamilyGroup, Commission and PortalLink models on THAT connection, so a model is never shared between tenant databases.
 * - READY tenants: the connection is the tenant's own database (tenantConnections.ts).
 * - LEGACY_SHARED tenants: the shared platform connection (until their data is migrated).
 * tenantContext puts the right set in the request context; services call tenantModels().
 * TENANT_COLLECTIONS lists what the tenant database initialization and the migration handle.
 */
import mongoose, { Connection, Model } from 'mongoose';
import { getContext } from '../context/requestContext.js';
import { customerSchema, ICustomer } from '../../modules/tenant/customers/customer.model.js';
import { staffProfileSchema, IStaffProfile } from '../../modules/tenant/staff/staffProfile.model.js';
import { policySchema, IPolicy } from '../../modules/tenant/policies/policy.model.js';
import { claimSchema, IClaim } from '../../modules/tenant/claims/claim.model.js';
import { insuranceCompanySchema, companyPlanSchema, IInsuranceCompany, ICompanyPlan } from '../../modules/tenant/insurers/insurer.model.js';
import { followUpSchema, IFollowUp } from '../../modules/tenant/followups/followUp.model.js';
import { familyGroupSchema, IFamilyGroup } from '../../modules/tenant/familyGroups/familyGroup.model.js';
import { commissionSchema, ICommission } from '../../modules/tenant/commissions/commission.model.js';
import { commissionAllocationSchema, commissionPaymentSchema, ICommissionAllocation, ICommissionPayment } from '../../modules/tenant/commissions/commissionPayment.model.js';
import { portalLinkSchema, IPortalLink } from '../../modules/tenant/portal/portalLink.model.js';
import { vaultDocumentSchema, IVaultDocument, documentGrantSchema, IDocumentGrant, documentRequestSchema, IDocumentRequest, documentActivitySchema, IDocumentActivity } from '../../modules/tenant/vault/vault.models.js';
import { counterSchema, ICounter } from '../../modules/tenant/codes/counter.model.js';
import { customerNoteSchema, ICustomerNote } from '../../modules/tenant/customerNotes/customerNote.model.js';
import { customerFileSchema, ICustomerFile } from '../../modules/tenant/customerFiles/customerFile.model.js';
import { premiumReceiptSchema, IPremiumReceipt } from '../../modules/tenant/premiumReceipts/premiumReceipt.model.js';
import { renewalRecordSchema, IRenewalRecord } from '../../modules/tenant/renewals/renewal.model.js';
import { extractionDraftSchema, IExtractionDraft } from '../../modules/tenant/extractions/extractionDraft.model.js';
import { customerRequestSchema, ICustomerRequest, claimAssistanceSchema, IClaimAssistanceRequest, customerNotificationSchema, ICustomerNotification } from '../../modules/tenant/customerRequests/customerRequests.models.js';

export interface TenantModels {
  Customer: Model<ICustomer>;
  StaffProfile: Model<IStaffProfile>;
  Policy: Model<IPolicy>;
  Claim: Model<IClaim>;
  InsuranceCompany: Model<IInsuranceCompany>;
  CompanyPlan: Model<ICompanyPlan>;
  FollowUp: Model<IFollowUp>;
  FamilyGroup: Model<IFamilyGroup>;
  Commission: Model<ICommission>;
  CommissionPayment: Model<ICommissionPayment>;
  CommissionAllocation: Model<ICommissionAllocation>;
  PortalLink: Model<IPortalLink>;
  ExtractionDraft: Model<IExtractionDraft>;
  // Insuraa Customer app (Phases 4-7)
  VaultDocument: Model<IVaultDocument>;
  DocumentGrant: Model<IDocumentGrant>;
  DocumentRequest: Model<IDocumentRequest>;
  DocumentActivity: Model<IDocumentActivity>;
  CustomerRequest: Model<ICustomerRequest>;
  ClaimAssistanceRequest: Model<IClaimAssistanceRequest>;
  CustomerNotification: Model<ICustomerNotification>;
  // Customer 360 and the premium calendar
  Counter: Model<ICounter>;
  CustomerNote: Model<ICustomerNote>;
  CustomerFile: Model<ICustomerFile>;
  RenewalRecord: Model<IRenewalRecord>;
  PremiumReceipt: Model<IPremiumReceipt>;
}

/** Model name -> schema. Collection names follow Mongoose defaults (customers, staffprofiles, ...). */
const SCHEMAS = {
  Customer: customerSchema,
  StaffProfile: staffProfileSchema,
  Policy: policySchema,
  Claim: claimSchema,
  InsuranceCompany: insuranceCompanySchema,
  CompanyPlan: companyPlanSchema,
  FollowUp: followUpSchema,
  FamilyGroup: familyGroupSchema,
  Commission: commissionSchema,
  CommissionPayment: commissionPaymentSchema,
  CommissionAllocation: commissionAllocationSchema,
  PortalLink: portalLinkSchema,
  ExtractionDraft: extractionDraftSchema,
  VaultDocument: vaultDocumentSchema,
  DocumentGrant: documentGrantSchema,
  DocumentRequest: documentRequestSchema,
  DocumentActivity: documentActivitySchema,
  CustomerRequest: customerRequestSchema,
  ClaimAssistanceRequest: claimAssistanceSchema,
  CustomerNotification: customerNotificationSchema,
  Counter: counterSchema,
  CustomerNote: customerNoteSchema,
  CustomerFile: customerFileSchema,
  RenewalRecord: renewalRecordSchema,
  PremiumReceipt: premiumReceiptSchema,
} as const;

export const TENANT_MODEL_NAMES = Object.keys(SCHEMAS) as (keyof TenantModels)[];

const cache = new WeakMap<Connection, TenantModels>();

export const modelsFor = (connection: Connection): TenantModels => {
  const existing = cache.get(connection);
  if (existing) return existing;
  const build = <K extends keyof TenantModels>(name: K): TenantModels[K] =>
    (connection.models[name] ?? connection.model(name, SCHEMAS[name] as never)) as TenantModels[K];
  const models: TenantModels = {
    Customer: build('Customer'),
    StaffProfile: build('StaffProfile'),
    Policy: build('Policy'),
    Claim: build('Claim'),
    InsuranceCompany: build('InsuranceCompany'),
    CompanyPlan: build('CompanyPlan'),
    FollowUp: build('FollowUp'),
    FamilyGroup: build('FamilyGroup'),
    Commission: build('Commission'),
    CommissionPayment: build('CommissionPayment'),
    CommissionAllocation: build('CommissionAllocation'),
    PortalLink: build('PortalLink'),
    ExtractionDraft: build('ExtractionDraft'),
    VaultDocument: build('VaultDocument'),
    DocumentGrant: build('DocumentGrant'),
    DocumentRequest: build('DocumentRequest'),
    DocumentActivity: build('DocumentActivity'),
    CustomerRequest: build('CustomerRequest'),
    ClaimAssistanceRequest: build('ClaimAssistanceRequest'),
    CustomerNotification: build('CustomerNotification'),
    Counter: build('Counter'),
    CustomerNote: build('CustomerNote'),
    CustomerFile: build('CustomerFile'),
    RenewalRecord: build('RenewalRecord'),
    PremiumReceipt: build('PremiumReceipt'),
  };
  cache.set(connection, models);
  return models;
};

/** Models on the shared platform connection, for LEGACY_SHARED tenants and the migration source. */
export const legacyModels = (): TenantModels => modelsFor(mongoose.connection);

/** The current request's tenant models. Throws (fails closed) outside a tenant request. */
export const tenantModels = (): TenantModels => {
  const models = getContext()?.models;
  if (!models) throw new Error('Tenant models used outside a tenant request context');
  return models;
};
