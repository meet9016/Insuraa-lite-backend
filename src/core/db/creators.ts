/**
 * Adds `{ _id, name, email }` of the platform users referenced by tenant documents (e.g.
 * createdBy). Tenant data lives in another database than users, so this replaces Mongoose
 * populate() with one lookup in the platform database. Only active members of the CURRENT tenant
 * are resolved; any other id is shown as null, so names of people outside the organization never
 * leak through tenant records.
 */
import { Types } from 'mongoose';
import { User } from '../../modules/platform/users/user.model.js';
import { Membership } from '../../modules/platform/memberships/membership.model.js';
import { getTenantId } from '../context/requestContext.js';

type WithRefs = Record<string, unknown>;

export const attachUsers = async <T extends object>(input: T[], fields: string[]): Promise<T[]> => {
  const docs = input as unknown as WithRefs[];
  const tenantId = getTenantId();
  const ids = new Set<string>();
  for (const d of docs) for (const f of fields) if (d[f]) ids.add(String(d[f]));
  if (ids.size === 0 || !tenantId) return input;
  const objectIds = [...ids].filter((i) => Types.ObjectId.isValid(i)).map((i) => new Types.ObjectId(i));
  const members = new Set((await Membership.find({ tenantId, userId: { $in: objectIds } }).select('userId').lean()).map((m) => m.userId.toString()));
  const users = await User.find({ _id: { $in: objectIds.filter((i) => members.has(i.toString())) } }).select('name email').lean();
  const byId = new Map(users.map((u) => [u._id.toString(), { _id: u._id, name: u.name, email: u.email }]));
  return docs.map((d) => {
    const out: WithRefs = { ...d };
    for (const f of fields) if (d[f]) out[f] = byId.get(String(d[f])) ?? null;
    return out as unknown as T;
  });
};
