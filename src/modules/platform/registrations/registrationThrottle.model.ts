/**
 * Counters that limit how many verification messages (SMS codes, confirmation emails) one mobile
 * number or one email address receives, across ALL registrations and ALL IP addresses (platform
 * collection `registrationthrottles`). One row per address and time window; the address is stored
 * only as a hash. Rows remove themselves when their window ends (TTL index).
 *
 * takeQuota() is one atomic update ("add 1 only while below the limit"), so parallel requests from
 * many IPs can never send more than the limit.
 */
import crypto from 'node:crypto';
import { Model, Schema, model } from 'mongoose';

export interface IRegistrationThrottle {
  _id: string;
  count: number;
  expiresAt: Date;
}

const registrationThrottleSchema = new Schema<IRegistrationThrottle>(
  {
    _id: { type: String, required: true },
    count: { type: Number, required: true, default: 0, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false }
);

registrationThrottleSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RegistrationThrottle: Model<IRegistrationThrottle> = model<IRegistrationThrottle>('RegistrationThrottle', registrationThrottleSchema);

const addressHash = (address: string) => crypto.createHash('sha256').update(address.trim().toLowerCase()).digest('hex').slice(0, 32);

/**
 * Counts one more message to `address` in the current `windowMs` window. Returns false (and counts
 * nothing) when `limit` messages were already counted in this window.
 */
export const takeQuota = async (kind: 'sms' | 'email', address: string, limit: number, windowMs: number, now = Date.now()): Promise<boolean> => {
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const _id = `${kind}:${addressHash(address)}:${windowMs}:${windowStart}`;
  // An upsert that finds the row at its limit tries to insert the same _id and gets a duplicate-key
  // error; so does the loser of two first-ever inserts. One retry tells the two apart.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const row = await RegistrationThrottle.findOneAndUpdate(
        { _id, count: { $lt: limit } },
        { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(windowStart + windowMs) } },
        { upsert: true, returnDocument: 'after' }
      ).lean();
      return Boolean(row);
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  }
  return false;
};
