/**
 * HTTP handlers of the customer app's Phase 4-7 endpoints. Rules live in the services
 * (tenant/vault/vault.service.ts, tenant/customerRequests/*.service.ts).
 */
import { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { ApiResponse } from '../../core/http/apiResponse.js';
import { ApiError } from '../../core/http/apiError.js';
import { VALIDATION_MESSAGE, toFieldErrors } from '../../core/middlewares/validate.middleware.js';
import { validatedQuery } from '../../core/http/validatedRequest.js';
import * as Vault from '../tenant/vault/vault.service.js';
import { discardUpload } from '../tenant/vault/vault.storage.js';
import * as Requests from '../tenant/customerRequests/customerRequests.service.js';
import * as Notifications from '../tenant/customerRequests/notifications.service.js';
import { CustomerAccount } from '../platform/customerAccounts/customerAccount.model.js';
import * as Push from '../platform/customerAccounts/customerPush.js';
import { currentCustomer } from './currentCustomer.js';
import { ContentQuery, ListDocumentsQuery, NotificationsQuery, uploadFields } from './customerFeatures.validation.js';

const id = (req: Request, key = 'id') => String(req.params[key]);

/** Streams a file with headers that keep it out of caches and browsers' content sniffing. */
export const sendFile = (res: Response, file: { stream: Readable; mimeType: string; sizeBytes: number; fileName: string }, disposition: 'inline' | 'attachment') => {
  const ascii = file.fileName.replace(/[^\w.\- ]+/g, '_');
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Length', String(file.sizeBytes));
  res.setHeader('Content-Disposition', `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  file.stream.on('error', () => res.destroy());
  file.stream.pipe(res);
};

/** Multipart text fields are validated here (after Multer), with the same strictness as JSON bodies. */
const uploadMeta = (req: Request) => {
  const parsed = uploadFields.safeParse(req.body ?? {});
  if (!parsed.success) throw new ApiError(400, VALIDATION_MESSAGE, toFieldErrors(parsed.error.issues), 'VALIDATION_FAILED');
  return { ...parsed.data, expiryDate: parsed.data.expiryDate || null, relatedPolicyId: parsed.data.relatedPolicyId || null };
};

// ---- vault ----
export const vaultSummary = async (_req: Request, res: Response) => ApiResponse.success(res, 'Vault', await Vault.summary());
export const listDocuments = async (req: Request, res: Response) => {
  const r = await Vault.list(validatedQuery<ListDocumentsQuery>(req));
  ApiResponse.success(res, 'Documents', r.items, { page: r.page, limit: r.limit, total: r.total, totalPages: Math.ceil(r.total / r.limit) });
};
export const uploadDocument = async (req: Request, res: Response) => {
  try {
    ApiResponse.success(res, 'Document uploaded', await Vault.upload(req.file!, uploadMeta(req)), undefined, 201);
  } finally {
    await discardUpload(req);
  }
};
export const addVersion = async (req: Request, res: Response) => {
  try {
    ApiResponse.success(res, 'New version uploaded', await Vault.addVersion(id(req), req.file!), undefined, 201);
  } finally {
    await discardUpload(req);
  }
};
export const getDocument = async (req: Request, res: Response) => ApiResponse.success(res, 'Document', await Vault.detail(id(req)));
export const updateDocument = async (req: Request, res: Response) => ApiResponse.success(res, 'Document updated', await Vault.update(id(req), req.body));
export const deleteDocument = async (req: Request, res: Response) => ApiResponse.success(res, 'Document deleted', await Vault.remove(id(req)));
export const documentContent = async (req: Request, res: Response) => {
  const q = validatedQuery<ContentQuery>(req);
  sendFile(res, await Vault.openOwn(id(req), q.version, q.disposition), q.disposition);
};
export const documentActivity = async (req: Request, res: Response) => ApiResponse.success(res, 'Activity', await Vault.activity(id(req)));
export const allActivity = async (_req: Request, res: Response) => ApiResponse.success(res, 'Activity', await Vault.activity());
export const shareTargets = async (_req: Request, res: Response) => ApiResponse.success(res, 'Share targets', await Vault.shareTargets());
export const share = async (req: Request, res: Response) => ApiResponse.success(res, 'Shared', await Vault.share(id(req), req.body), undefined, 201);
export const revokeGrant = async (req: Request, res: Response) => ApiResponse.success(res, 'Access revoked', await Vault.revokeGrant(id(req, 'grantId')));
export const myGrants = async (_req: Request, res: Response) => ApiResponse.success(res, 'Shared documents', await Vault.myGrants());

// ---- document requests ----
export const documentRequests = async (req: Request, res: Response) => ApiResponse.success(res, 'Document requests', await Vault.myRequests((req.query as { status?: string }).status));
export const documentRequest = async (req: Request, res: Response) => ApiResponse.success(res, 'Document request', await Vault.myRequest(id(req)));
export const approveDocumentRequest = async (req: Request, res: Response) => ApiResponse.success(res, 'Request approved', await Vault.approveRequest(id(req), req.body));
export const rejectDocumentRequest = async (req: Request, res: Response) => ApiResponse.success(res, 'Request declined', await Vault.rejectRequest(id(req), req.body.reason));

// ---- customer requests ----
export const createRequest = async (req: Request, res: Response) => ApiResponse.success(res, 'Request sent', await Requests.createRequest(req.body), undefined, 201);
export const requests = async (_req: Request, res: Response) => ApiResponse.success(res, 'Requests', await Requests.myRequests());
export const request = async (req: Request, res: Response) => ApiResponse.success(res, 'Request', await Requests.myRequest(id(req)));
export const cancelRequest = async (req: Request, res: Response) => ApiResponse.success(res, 'Request cancelled', await Requests.cancelRequest(id(req)));

// ---- notifications ----
export const notifications = async (req: Request, res: Response) => {
  const q = validatedQuery<NotificationsQuery>(req);
  const r = await Notifications.list(currentCustomer().customerId, { unread: q.unread === 'true', page: q.page, limit: q.limit });
  ApiResponse.success(res, 'Notifications', r.items, { page: r.page, limit: r.limit, total: r.total, totalPages: Math.ceil(r.total / r.limit), unread: r.unread });
};
export const unreadCount = async (_req: Request, res: Response) => ApiResponse.success(res, 'Unread', { unread: await Notifications.unreadCount(currentCustomer().customerId) });
export const markRead = async (req: Request, res: Response) => {
  if (!(await Notifications.markRead(currentCustomer().customerId, id(req)))) throw ApiError.notFound('Notification not found');
  ApiResponse.success(res, 'Marked as read');
};
export const markAllRead = async (_req: Request, res: Response) => ApiResponse.success(res, 'All read', { updated: await Notifications.markAllRead(currentCustomer().customerId) });

// ---- claim assistance ----
export const createAssistance = async (req: Request, res: Response) => ApiResponse.success(res, 'Request sent', await Requests.createAssistance(req.body), undefined, 201);
export const assistanceList = async (_req: Request, res: Response) => ApiResponse.success(res, 'Claim assistance', await Requests.myAssistance());
export const assistance = async (req: Request, res: Response) => ApiResponse.success(res, 'Claim assistance', await Requests.myAssistanceOne(id(req)));
export const replyAssistance = async (req: Request, res: Response) => ApiResponse.success(res, 'Message sent', await Requests.replyAssistance(id(req), req.body));
export const cancelAssistance = async (req: Request, res: Response) => ApiResponse.success(res, 'Request cancelled', await Requests.cancelAssistance(id(req)));

// ---- account-level: notification preferences, devices ----
export const getPreferences = async (req: Request, res: Response) => ApiResponse.success(res, 'Preferences', req.customerAccount!.notificationPrefs);
export const updatePreferences = async (req: Request, res: Response) => {
  const set = Object.fromEntries(Object.entries(req.body).map(([k, v]) => [`notificationPrefs.${k}`, v]));
  const a = await CustomerAccount.findByIdAndUpdate(req.customerAccount!._id, { $set: set }, { returnDocument: 'after' }).lean();
  ApiResponse.success(res, 'Preferences saved', a!.notificationPrefs);
};
export const registerDevice = async (req: Request, res: Response) => {
  await Push.registerDevice(req.customerAccount!._id, req.customerAuth!.sessionId, req.body);
  ApiResponse.success(res, 'Device registered');
};
export const unregisterDevice = async (req: Request, res: Response) => {
  await Push.unregisterDevice(req.customerAccount!._id, req.customerAuth!.sessionId);
  ApiResponse.success(res, 'Device removed');
};
