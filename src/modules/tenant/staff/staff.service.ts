/**
 * Staff directory for the current tenant: the organization's active members (platform
 * memberships, with name and email) combined with their organization profile (StaffProfile in
 * the tenant's database). Profiles can only be created for people who are active members of THIS
 * organization; the member list always comes from the platform, never from client input.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { Membership } from '../../platform/memberships/membership.model.js';
import { IUser } from '../../platform/users/user.model.js';
import { UpdateStaffProfileInput } from './staff.validation.js';

const members = async (userId?: string) => {
  const tenantId = getTenantId()!;
  const filter: Record<string, unknown> = { tenantId, status: 'active' };
  if (userId) filter.userId = new Types.ObjectId(userId);
  return Membership.find(filter).populate<{ userId: IUser }>('userId', 'name email').sort({ createdAt: 1 }).lean();
};

export class StaffService {
  static async list() {
    const rows = await members();
    const profiles = await tenantModels()
      .StaffProfile.find({ userId: { $in: rows.map((m) => m.userId._id) } })
      .lean();
    const byUser = new Map(profiles.map((p) => [p.userId.toString(), p]));
    return rows.map((m) => ({
      userId: m.userId._id.toString(),
      name: m.userId.name,
      email: m.userId.email,
      role: m.role,
      joinedAt: m.joinedAt ?? null,
      profile: byUser.get(m.userId._id.toString()) ?? null,
    }));
  }

  static async get(userId: string) {
    if (!Types.ObjectId.isValid(userId)) throw ApiError.badRequest('Invalid user id.');
    const [member] = await members(userId);
    if (!member) throw ApiError.notFound('Staff member not found.');
    const profile = await tenantModels().StaffProfile.findOne({ userId: member.userId._id }).lean();
    return { userId, name: member.userId.name, email: member.userId.email, role: member.role, joinedAt: member.joinedAt ?? null, profile };
  }

  static async upsertProfile(userId: string, input: UpdateStaffProfileInput, actorId: Types.ObjectId) {
    if (!Types.ObjectId.isValid(userId)) throw ApiError.badRequest('Invalid user id.');
    const [member] = await members(userId);
    if (!member) throw ApiError.notFound('Staff member not found.');
    const { StaffProfile } = tenantModels();
    const update = { ...input, ...(input.joiningDate ? { joiningDate: new Date(input.joiningDate) } : {}), updatedBy: actorId };
    try {
      const existing = await StaffProfile.findOne({ userId: member.userId._id });
      if (existing) {
        existing.set(update);
        await existing.save();
      } else {
        await StaffProfile.create({ userId: member.userId._id, ...update });
      }
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw ApiError.conflict('Another staff member already uses this employee code.', 'DUPLICATE');
      throw error;
    }
    return StaffService.get(userId);
  }
}
