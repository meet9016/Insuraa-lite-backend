/**
 * Super Admin "create client": creates the organization, invites its owner (no password is set or
 * shown by the Super Admin; the owner sets their own when accepting) and, when provisioning is on,
 * opens the provisioning job so the client's own project, M0 cluster and database are prepared.
 * Audited. The response shows the provisioning state, never infrastructure secrets.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { User } from '../users/user.model.js';
import { Tenant } from './tenant.model.js';
import { TenantService } from './tenant.service.js';
import { InvitationService } from '../invitations/invitation.service.js';
import { ProvisioningService } from '../atlas/provisioning.service.js';
import { AuditService } from '../audit/audit.service.js';
import { CreateTenantBody } from './tenant.validation.js';

export class TenantOnboardingService {
  static async createClient(input: CreateTenantBody, actor: { id: Types.ObjectId; name: string }) {
    const ownerEmail = input.owner.email.toLowerCase().trim();
    if (await User.exists({ email: ownerEmail, isSuperAdmin: true })) throw ApiError.badRequest('A super admin account cannot own a client.');

    const tenant = await TenantService.createTenantShell(input, actor.id);
    await AuditService.record({
      actor: { kind: 'user', id: actor.id.toString() },
      action: 'tenant.created',
      resourceType: 'Tenant',
      resourceId: tenant._id.toString(),
      metadata: { name: tenant.name, provisioningMode: env.PROVISIONING_MODE },
    });

    const invitation = await InvitationService.create(tenant._id, { userId: actor.id, role: null, name: actor.name, actorKind: 'user' }, { email: ownerEmail, role: 'owner' });

    let provisioning: { jobId: string; status: string } | null = null;
    if (env.PROVISIONING_MODE !== 'off') {
      const { job } = await ProvisioningService.requestProvisioning(tenant._id, { kind: 'user', id: actor.id.toString() });
      provisioning = { jobId: job._id.toString(), status: job.status };
    }
    const fresh = await Tenant.findById(tenant._id).lean();
    return { tenant: { ...TenantService.toPublic(fresh!), createdAt: fresh!.createdAt }, invitation, provisioning };
  }
}
