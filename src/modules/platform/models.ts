/**
 * Registers every platform model (and the legacy shared tenant models) on the default
 * connection, so scripts can create all indexes with mongoose.modelNames(). Import for its side
 * effects only: `import '../modules/platform/models.js'`.
 */
import './users/user.model.js';
import './users/passwordReset.model.js';
import './tenants/tenant.model.js';
import './memberships/membership.model.js';
import './plans/plan.model.js';
import './billing/subscription.model.js';
import './billing/payment.model.js';
import './credentials/credential.model.js';
import './sessions/session.model.js';
import './invitations/invitation.model.js';
import './email/emailJob.model.js';
import './audit/auditLog.model.js';
import './atlas/atlasOrganization.model.js';
import './atlas/atlasProject.model.js';
import './atlas/atlasCluster.model.js';
import './atlas/provisioningJob.model.js';
import './registrations/registration.model.js';
import './registrations/registrationThrottle.model.js';
import './workers/workerHeartbeat.model.js';
import './extractions/extractionJob.model.js';
import './extractions/aiCreditLedger.model.js';
import './masters/masters.model.js';
import './crm/clientNote.model.js';
import './customerAccounts/customerAccount.model.js';
import './customerAccounts/customerLink.model.js';
import './customerAccounts/customerInvitation.model.js';
import './customerAccounts/customerPasswordReset.model.js';
import './customerAccounts/customerPush.js';
import './storage/storageModels.js';
import { legacyModels } from '../../core/db/tenantModels.js';

// Customer, StaffProfile, Policy and Claim on the shared connection (LEGACY_SHARED tenants).
legacyModels();
