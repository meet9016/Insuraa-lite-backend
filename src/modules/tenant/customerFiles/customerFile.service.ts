/**
 * Files the agency keeps about a customer (customerFile.model.ts).
 *
 * - Upload: the same content checks and malware scan as the customer vault (vault.storage.ts). Unlike
 *   there, a scanner that fails refuses the file: nothing here is kept without a passed scan (unless
 *   MALWARE_SCAN_MODE=off, where nothing is scanned).
 * - list() also returns the PDFs attached to the customer's policies (source 'policy'): one place for
 *   everything, without copying. They are opened through the policy document endpoint.
 * - Who may see a file: customers/customerRecords.ts. People delete their own; admins any.
 * - Google Drive (platform/storage): when the agency connected its Google account, a new upload is
 *   saved on the server as always and queued (driveSync) for the background copy to the agency's
 *   Drive; it opens from wherever its record says (`storage` in lists: server / drive / copying).
 *   Existing files are never moved.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { getContext, getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { attachUsers } from '../../../core/db/creators.js';
import { hasRoleAtLeast, TenantRoleType } from '../../platform/memberships/roles.js';
import * as AuditService from '../../platform/audit/audit.service.js';
import { policyScope } from '../policies/policyAccess.js';
import { accessibleCustomer, customerPolicy, recordScope } from '../customers/customerRecords.js';
import { cleanName, getScanner, getVaultStore, inspectUpload } from '../vault/vault.storage.js';
import { queueForDrive, storageBadge } from '../../platform/storage/driveDocuments.js';
import { prepareStored } from '../../platform/storage/documentStorage.js';
import { documentEtag } from '../../platform/storage/documentDelivery.js';
import { FileCategory, ICustomerFile } from './customerFile.model.js';

export interface FileActor {
  userId: Types.ObjectId;
  role: TenantRoleType;
}

const audit = (actor: FileActor, action: string, f: Pick<ICustomerFile, '_id' | 'customerId' | 'name'>) =>
  AuditService.record({ actor: { kind: 'user', id: actor.userId.toString() }, action: `tenant.customer.file_${action}`, resourceType: 'Customer', resourceId: f.customerId.toString(), metadata: { tenantId: getTenantId()?.toString(), fileId: f._id.toString(), name: f.name } });

type Person = { _id: Types.ObjectId; name: string } | null;

const present = async (rows: ICustomerFile[]) => {
  const policies = await tenantModels().Policy.find({ _id: { $in: rows.map((r) => r.policyId).filter((p): p is Types.ObjectId => !!p) } }).select('policyNumber').lean();
  const number = new Map(policies.map((p) => [p._id.toString(), p.policyNumber]));
  const withUsers = await attachUsers(rows.map((r) => ({ ...r })), ['createdBy']);
  const me = getContext()?.userId?.toString();
  return withUsers.map((f, i) => ({
    _id: f._id.toString(),
    source: 'file' as 'file' | 'policy',
    category: f.category as string,
    name: f.name,
    documentDate: f.documentDate ?? null,
    mimeType: f.mimeType,
    sizeBytes: f.sizeBytes,
    pages: f.pages ?? null,
    policy: f.policyId && number.has(f.policyId.toString()) ? { _id: f.policyId.toString(), policyNumber: number.get(f.policyId.toString())! } : null,
    uploadedBy: f.createdBy as unknown as Person,
    uploadedAt: f.createdAt,
    mine: rows[i].createdBy.toString() === me,
    storage: storageBadge(rows[i]),
  }));
};

export const list = async (customerId: string, q: { policyId?: string }) => {
  const customer = await accessibleCustomer(customerId);
  await customerPolicy(customer._id, q.policyId);
  const { CustomerFile, Policy } = tenantModels();
  const policyId = q.policyId ? new Types.ObjectId(q.policyId) : null;
  const [rows, policies] = await Promise.all([
    CustomerFile.find({ $and: [await recordScope([customer._id]), { deletedAt: null }, ...(policyId ? [{ policyId }] : [])] }).sort({ createdAt: -1 }).limit(500).lean(),
    Policy.find({ ...policyScope(), customerId: customer._id, ...(policyId ? { _id: policyId } : {}), 'documents.0': { $exists: true } }).select('policyNumber documents').lean(),
  ]);
  const attached = policies.flatMap((p) => (p.documents ?? []).map((d) => ({ p, d })));
  const uploaders = await attachUsers(attached.map((a) => ({ by: a.d.uploadedBy as unknown })), ['by']);
  const policyFiles = attached.map(({ p, d }, i) => ({
    _id: d.documentId,
    source: 'policy' as 'file' | 'policy',
    category: 'Policy Document',
    name: d.fileName,
    documentDate: null as Date | null,
    mimeType: 'application/pdf',
    sizeBytes: d.sizeBytes,
    pages: d.pages ?? null,
    policy: { _id: p._id.toString(), policyNumber: p.policyNumber },
    uploadedBy: uploaders[i].by as Person,
    uploadedAt: d.uploadedAt,
    mine: false,
    storage: storageBadge(d),
  }));
  return [...(await present(rows as ICustomerFile[])), ...policyFiles].sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime());
};

export const upload = async (customerId: string, file: { path: string; originalname: string }, input: { name?: string; category: FileCategory; policyId?: string; documentDate?: string }, actor: FileActor) => {
  const customer = await accessibleCustomer(customerId);
  const policy = await customerPolicy(customer._id, input.policyId);
  const info = await inspectUpload(file.path, file.originalname);
  const scan = await getScanner().scan(file.path);
  if (scan === 'infected') throw new ApiError(422, 'This file was blocked by the security scan.', undefined, 'FILE_BLOCKED');
  if (scan === 'error') throw ApiError.serviceUnavailable('The file could not be checked for viruses. Try again in a moment.', 'SCAN_UNAVAILABLE');
  const _id = new Types.ObjectId();
  const driveSync = await queueForDrive('agency_customer_file');
  const storageKey = await getVaultStore().put({ tenantId: getTenantId()!.toString(), customerId: customer._id.toString(), documentId: _id.toString(), versionId: new Types.ObjectId().toString() }, file.path);
  let doc;
  try {
    doc = await tenantModels().CustomerFile.create({
      _id,
      customerId: customer._id,
      policyId: policy?._id ?? null,
      category: input.category,
      name: cleanName(input.name || file.originalname) || 'Document',
      documentDate: input.documentDate ? new Date(input.documentDate) : null,
      storageKey,
      ...info,
      ...(driveSync ? { driveSync } : {}),
      createdBy: actor.userId,
      updatedBy: actor.userId,
    });
  } catch (error) {
    await getVaultStore().remove(storageKey).catch(() => undefined);
    throw error;
  }
  await audit(actor, 'uploaded', doc);
  return (await present([doc.toObject() as ICustomerFile]))[0];
};

const load = async (customerId: string, fileId: string) => {
  const customer = await accessibleCustomer(customerId);
  const file = await tenantModels().CustomerFile.findOne({ _id: new Types.ObjectId(fileId), deletedAt: null, ...(await recordScope([customer._id])) });
  if (!file) throw ApiError.notFound('Document not found');
  return file;
};

const EXT: Record<string, string> = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' };

export const open = async (customerId: string, fileId: string) => {
  const file = await load(customerId, fileId);
  // Nothing is read yet: the route answers "not modified" or reads only the part asked for.
  const content = await prepareStored(file, file._id.toString(), (range) => getVaultStore().open(file.storageKey, range));
  const fileName = /\.(pdf|jpe?g|png)$/i.test(file.name) ? file.name : `${file.name}${EXT[file.mimeType] ?? ''}`;
  return { content, mimeType: file.mimeType, sizeBytes: file.sizeBytes, fileName, etag: documentEtag('file', file._id.toString(), file.sha256, file.sizeBytes) };
};

export const remove = async (customerId: string, fileId: string, actor: FileActor) => {
  const file = await load(customerId, fileId);
  if (!file.createdBy.equals(actor.userId) && !hasRoleAtLeast(actor.role, 'admin')) throw ApiError.forbidden('Only the person who uploaded a document, or an admin, can delete it.', 'FILE_NOT_YOURS');
  const now = new Date();
  file.set({ deletedAt: now, purgeAfter: new Date(now.getTime() + env.VAULT_DELETE_RETENTION_DAYS * 86_400_000), updatedBy: actor.userId });
  await file.save();
  await audit(actor, 'deleted', file);
};
