/**
 * Push notifications of the Insuraa Customer app (Phase 6) — delivery architecture only.
 *
 * CustomerDevice (platform `customerdevices`): one push token per signed-in app session (registered by
 * the app, removed when that session ends or the app unregisters it).
 * PushTransport: how a push leaves the server.
 *   outbox    development/test: kept in memory, readable at GET /api/dev/push (nothing is sent)
 *   disabled  nothing is sent
 * A real provider (e.g. Firebase Cloud Messaging) needs its project credentials and a transport class
 * implementing PushTransport; none is configured, so real push delivery is NOT available yet.
 * Push texts never contain document names, numbers, amounts or medical details (FR-NOT-02).
 */
import { Schema, model, Types, Model } from 'mongoose';
import { env } from '../../../config/env.js';

export interface ICustomerDevice {
  _id: Types.ObjectId;
  accountId: Types.ObjectId;
  sessionId: Types.ObjectId;
  platform: 'android' | 'ios';
  token: string;
  appVersion?: string | null;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const deviceSchema = new Schema<ICustomerDevice>(
  {
    accountId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    sessionId: { type: Schema.Types.ObjectId, required: true },
    platform: { type: String, enum: ['android', 'ios'], required: true },
    token: { type: String, required: true, maxlength: 4096, select: false },
    appVersion: { type: String, default: null, maxlength: 20 },
    lastSeenAt: { type: Date, required: true },
  },
  { timestamps: true, toJSON: { versionKey: false, transform: (_d, r: Record<string, unknown>) => (delete r.token, r) } }
);
deviceSchema.index({ sessionId: 1 }, { unique: true });
deviceSchema.index({ accountId: 1 });
export const CustomerDevice: Model<ICustomerDevice> = model<ICustomerDevice>('CustomerDevice', deviceSchema);

export interface PushMessage {
  to: string;
  platform: 'android' | 'ios';
  type: string;
  language: string;
  params: Record<string, string | number>;
  data: Record<string, string>;
  sentAt: Date;
}

export interface PushTransport {
  readonly name: string;
  send(message: PushMessage): Promise<void>;
}

class PushOutbox implements PushTransport {
  readonly name = 'outbox';
  readonly messages: PushMessage[] = [];
  async send(message: PushMessage) {
    this.messages.push(message);
    if (this.messages.length > 200) this.messages.shift();
  }
}
class DisabledPush implements PushTransport {
  readonly name = 'disabled';
  async send() {}
}

export const pushOutbox = new PushOutbox();
let transport: PushTransport = env.PUSH_TRANSPORT === 'outbox' ? pushOutbox : new DisabledPush();
export const setPushTransport = (next: PushTransport) => {
  transport = next;
};

/** Sends to every registered device of the account; failures are logged, never thrown. */
export const pushToAccount = async (accountId: Types.ObjectId, language: string, type: string, params: Record<string, string | number>, data: Record<string, string>) => {
  const devices = await CustomerDevice.find({ accountId }).select('+token').lean();
  for (const d of devices) {
    try {
      await transport.send({ to: d.token, platform: d.platform, type, language, params, data, sentAt: new Date() });
    } catch {
      console.warn(`🔔 Push (${type}) could not be sent via ${transport.name}.`);
    }
  }
  return devices.length;
};

export const registerDevice = async (accountId: Types.ObjectId, sessionId: string, input: { platform: 'android' | 'ios'; token: string; appVersion?: string }) =>
  CustomerDevice.findOneAndUpdate(
    { sessionId: new Types.ObjectId(sessionId) },
    { $set: { accountId, platform: input.platform, token: input.token, appVersion: input.appVersion ?? null, lastSeenAt: new Date() } },
    { upsert: true, returnDocument: 'after' }
  ).lean();

export const unregisterDevice = (accountId: Types.ObjectId, sessionId: string) => CustomerDevice.deleteOne({ accountId, sessionId: new Types.ObjectId(sessionId) });
export const forgetSessions = (filter: { accountId?: Types.ObjectId; sessionId?: Types.ObjectId }) => CustomerDevice.deleteMany(filter);
