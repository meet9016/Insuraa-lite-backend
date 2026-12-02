/**
 * Mounts every module under /api.
 *
 * /v1/auth (client auth + invitations + password reset), /v1/app/* (tenant token +
 * tenantContext: tab binding, membership, lifecycle access check, READY gate; this includes
 * billing, so a company whose trial ended or that is suspended is refused everywhere, billing too),
 * /v1/platform/auth (super admins and Insuraa staff), /v1/platform/crm (super admins and staff;
 * staff limited to their assigned clients by CrmService) and /v1/platform/* (super admin only:
 * clients, plans, users, provisioning, Atlas organizations, staff management, sales overview).
 * /dev/emails (email previews / test sends) and /dev/sms (SMS codes) exist only outside production;
 * /dev/outbox (captured emails) only under APP_ENV=test. With the outbox
 * transports (local preview of what would be sent).
 */
import { Router, Request, Response } from 'express';
import { env } from '../config/env.js';
import { ApiResponse } from '../core/http/apiResponse.js';
import { requirePlatform, requirePlatformTeam } from '../core/middlewares/authenticate.middleware.js';
import { tenantContext } from '../core/middlewares/tenantContext.middleware.js';
import { authRoutes, platformAuthRoutes } from '../modules/auth/auth.routes.js';
import { customer360Routes } from '../modules/tenant/customers/customer360.routes.js';
import { premiumReceiptRoutes } from '../modules/tenant/premiumReceipts/premiumReceipt.routes.js';
import { renewalRoutes } from '../modules/tenant/renewals/renewal.routes.js';
import { customerRoutes } from '../modules/tenant/customers/customer.routes.js';
import { teamRoutes } from '../modules/tenant/team/team.routes.js';
import { staffRoutes } from '../modules/tenant/staff/staff.routes.js';
import { policyRoutes } from '../modules/tenant/policies/policy.routes.js';
import { claimRoutes } from '../modules/tenant/claims/claim.routes.js';
import { tenantBillingRoutes } from '../modules/tenant/billing/billing.routes.js';
import { extractionRoutes } from '../modules/tenant/extractions/extraction.routes.js';
import { creditRoutes } from '../modules/tenant/credits/credits.routes.js';
import { reportRoutes } from '../modules/tenant/reports/reports.routes.js';
import { insurerRoutes } from '../modules/tenant/insurers/insurer.routes.js';
import { insuranceTypeRoutes } from '../modules/tenant/insurers/insuranceType.routes.js';
import { agentRoutes } from '../modules/tenant/agents/agent.routes.js';
import { followUpRoutes } from '../modules/tenant/followups/followUp.routes.js';
import { familyGroupRoutes } from '../modules/tenant/familyGroups/familyGroup.routes.js';
import { commissionRoutes } from '../modules/tenant/commissions/commission.routes.js';
import { superAdminRoutes } from '../modules/super-admin/superAdmin.routes.js';
import { crmRoutes } from '../modules/platform/crm/crm.routes.js';
import { customerAppRoutes } from '../modules/customer/customerApp.routes.js';
import { customerAppAccessRoutes } from '../modules/tenant/customerAppAccess/customerAppAccess.routes.js';
import { customerWorkRoutes } from '../modules/tenant/customerRequests/staff.routes.js';
import { pushOutbox } from '../modules/platform/customerAccounts/customerPush.js';
import { emailDevRoutes, outboxRoute } from '../modules/platform/email/email.dev.routes.js';
import { smsOutbox } from '../modules/platform/integrations/sms.service.js';

const router = Router();

router.get('/health', (_req: Request, res: Response) => {
  ApiResponse.success(res, 'Insuraa Lite Backend is healthy and running', {
    status: 'UP',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// ---- Auth (public + any logged-in client user) ----
router.use('/v1/auth', authRoutes);

// The PIN customer portal (/v1/portal) is retired: customers use the Insuraa customer app instead.
// Its links and data are kept in the database (tenant/portal) but no route serves them any more.

// ---- Insuraa Customer mobile app: customer tokens only (customerAuth.middleware.ts) ----
// The agency comes from the customer's token + link, re-checked on every request; customer tokens are
// refused by every /v1/app, /v1/auth and /v1/platform route (verifyAccessToken accepts only tenant/platform).
router.use('/v1/customer', customerAppRoutes);

// ---- Client app: tenant token required, data from that tenant's own database ----
// Billing has the same lifecycle check as the rest of /v1/app: a blocked company is refused here too
// (no online payment in this phase; a Super Admin activates plans).
router.use('/v1/app/billing', tenantContext(), tenantBillingRoutes);

const app = Router();
app.use(tenantContext());
// Customer app access (invite / revoke) for a customer record; before the customer CRUD routes.
app.use('/customers', customerAppAccessRoutes);
app.use('/customers', customerRoutes);
// Customer 360: activity, notes, agency files and the customer's group.
app.use('/customers', customer360Routes);
app.use('/policies', policyRoutes);
app.use('/claims', claimRoutes);
app.use('/staff', staffRoutes);
app.use('/team', teamRoutes);
// AI policy extraction (upload one PDF, read its first 12 pages; nothing is saved as a policy).
app.use('/policy-extractions', extractionRoutes);
// Policy credits: the company's pool and its agents' allocations (one credit per PDF read).
app.use('/policy-credits', creditRoutes);
// Reports hub: registers and analytics, viewable and downloadable as CSV.
app.use('/reports', reportRoutes);
// The company's own insurance companies and plans (policy form selects).
app.use('/insurers', insurerRoutes);
app.use('/insurance-types', insuranceTypeRoutes);
// Agents (members with the agent role), policy follow-ups, family groups and commission records.
app.use('/agents', agentRoutes);
app.use('/follow-ups', followUpRoutes);
app.use('/family-groups', familyGroupRoutes);
// Premium calendar and renewal work.
app.use('/renewals', renewalRoutes);
app.use('/premium-receipts', premiumReceiptRoutes);
app.use('/commissions', commissionRoutes);
// Insuraa Customer app work for staff: document requests, shared documents, customer requests, claim assistance.
app.use('/', customerWorkRoutes);
router.use('/v1/app', app);

// ---- Super admin: platform token required ----
router.use('/v1/platform/auth', platformAuthRoutes);
// Mounted before the super-admin-only router: staff reach ONLY these platform routes.
router.use('/v1/platform/crm', ...requirePlatformTeam, crmRoutes);
router.use('/v1/platform', ...requirePlatform, superAdminRoutes);

// ---- Development only: email previews and test sends (never in production) ----
if (env.APP_ENV !== 'production') router.use('/dev', emailDevRoutes());
// ---- Tests only: read emails captured in memory (APP_ENV=test never uses SMTP) ----
if (env.APP_ENV === 'test') router.get('/dev/outbox', outboxRoute);
if (env.APP_ENV !== 'production' && env.PUSH_TRANSPORT === 'outbox') {
  router.get('/dev/push', (_req: Request, res: Response) => {
    ApiResponse.success(res, 'Development push outbox', pushOutbox.messages.slice(-50).reverse().map(({ to, ...m }) => ({ ...m, to: `…${to.slice(-6)}` })));
  });
}
if (env.APP_ENV !== 'production' && env.SMS_PROVIDER === 'outbox') {
  router.get('/dev/sms', (req: Request, res: Response) => {
    const to = typeof req.query.to === 'string' ? req.query.to.replace(/\s/g, '') : undefined;
    const messages = smsOutbox.messages.filter((m) => !to || m.to.endsWith(to.replace(/^\+?91/, ''))).slice(-50).reverse();
    ApiResponse.success(res, 'Development SMS outbox', messages);
  });
}

export default router;
