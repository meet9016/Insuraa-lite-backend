/**
 * Audit entries for Drive storage (existing platform `auditlogs`, AuditService.record).
 * Only the fields listed here are ever written: ids, the action and a status/error code. Never a
 * token, authorization code, verifier, Drive file id, file name or content. The audit model also
 * redacts token-looking values (auditRedaction.ts).
 */
export const DRIVE_AUDIT_ACTIONS = [
  'storage.account_connect_started',
  'storage.account_connected',
  'storage.account_connect_refused',
  'storage.account_disconnected',
  'storage.account_revoked',
  'storage.folder_created',
  'storage.quota_warning',
  'storage.retry_requested',
  'document.stored_in_drive',
  'document.viewed',
  'document.downloaded',
  'document.trashed_in_drive',
  'document.upload_failed',
  'document.download_failed',
  'document.access_denied',
] as const;
export type DriveAuditAction = (typeof DRIVE_AUDIT_ACTIONS)[number];

export interface DriveAuditInput {
  action: DriveAuditAction;
  tenantId: string;
  userId?: string | null;
  storageAccountId?: string | null;
  documentId?: string | null;
  documentKind?: string | null;
  customerId?: string | null;
  policyId?: string | null;
  code?: string | null;
  level?: number | null;
  count?: number | null;
}

const ID = /^[a-f0-9]{24}$/;
const pick = (v: string | null | undefined) => (typeof v === 'string' && ID.test(v) ? v : undefined);

/** The audit entry to record (the caller passes it to AuditService.record). */
export const driveAuditEntry = (input: DriveAuditInput) => {
  if (!DRIVE_AUDIT_ACTIONS.includes(input.action)) throw new Error('Unknown storage audit action.');
  if (!ID.test(input.tenantId)) throw new Error('Invalid tenant id.');
  const metadata: Record<string, unknown> = { tenantId: input.tenantId };
  const ids = { storageAccountId: pick(input.storageAccountId), documentId: pick(input.documentId), customerId: pick(input.customerId), policyId: pick(input.policyId) };
  for (const [k, v] of Object.entries(ids)) if (v) metadata[k] = v;
  if (input.documentKind && /^[a-z_]{1,40}$/.test(input.documentKind)) metadata.documentKind = input.documentKind;
  if (input.code && /^[A-Z_]{1,60}$/.test(input.code)) metadata.code = input.code;
  if (typeof input.level === 'number') metadata.level = input.level;
  if (typeof input.count === 'number' && Number.isInteger(input.count) && input.count >= 0) metadata.count = input.count;
  return {
    actor: input.userId && ID.test(input.userId) ? { kind: 'user' as const, id: input.userId } : { kind: 'system' as const, id: 'storage' },
    action: input.action,
    resourceType: 'Tenant' as const,
    resourceId: input.tenantId,
    metadata,
  };
};
