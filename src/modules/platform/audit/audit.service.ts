/**
 * Writes and reads infrastructure audit entries (platform collection `auditlogs`).
 * record() stores one entry for the running environment; its metadata is redacted by the model
 * (auditRedaction.ts). listForResource() returns a resource's history, newest first (optionally
 * only actions matching a prefix). Super Admin reads a client's entries through
 * GET /v1/platform/tenants/:id/audit.
 */
import { ClientSession } from 'mongoose';
import { AuditLog, IAuditLog } from './auditLog.model.js';

export interface AuditEntryInput {
  actor: IAuditLog['actor'];
  action: string;
  resourceType: IAuditLog['resourceType'];
  resourceId: string;
  metadata?: Record<string, unknown>;
}

export class AuditService {
  static async record(entry: AuditEntryInput, session?: ClientSession): Promise<IAuditLog> {
    const [doc] = await AuditLog.create([{ ...entry, metadata: entry.metadata ?? {} }], { session });
    return doc.toObject() as IAuditLog;
  }

  static async listForResource(resourceType: IAuditLog['resourceType'], resourceId: string, limit = 50, actionPrefixes?: string[]) {
    const actions = actionPrefixes?.length ? { action: { $in: actionPrefixes.map((p) => new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)) } } : {};
    return AuditLog.find({ resourceType, resourceId, ...actions }).sort({ at: -1, _id: -1 }).limit(Math.min(limit, 200)).lean();
  }
}
