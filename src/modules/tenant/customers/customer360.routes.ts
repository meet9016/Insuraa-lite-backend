/**
 * Customer 360 routes, mounted at /api/v1/app/customers (with customer.routes.ts):
 *
 *   GET    /:id/timeline                  activity, newest first (?policyId for one policy)  customers.read
 *   POST   /:id/notes                     add a note                                         customers.update
 *   PATCH  /:id/notes/:noteId             edit (own notes)                                   customers.update
 *   DELETE /:id/notes/:noteId             delete (own notes; admins any)                     customers.update
 *   POST   /:id/notes/:noteId/done        complete a note's reminder                         customers.update
 *   GET    /:id/files                     agency files and policy PDFs                       customers.read
 *   POST   /:id/files                     upload (multipart: file, category, ...)            customers.update
 *   GET    /:id/files/:fileId/content     the file                                           customers.read
 *   DELETE /:id/files/:fileId             delete (own uploads; admins any)                   customers.update
 *   POST   /:id/group                     put the customer in a group (existing or new)      familyGroups.manage
 *   DELETE /:id/group/:groupId            take the customer out of it                        familyGroups.manage
 * Which customers, notes and files a member reaches: customerAccess.ts, customerRecords.ts.
 */
import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { ApiError } from '../../../core/http/apiError.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requirePermission } from '../../../core/middlewares/tenantContext.middleware.js';
import { objectId, objectIdParam } from '../../../core/validation/common.js';
import { sendStoredDocument } from '../../platform/storage/documentDelivery.js';
import * as NoteService from '../customerNotes/customerNote.service.js';
import { createNoteSchema, updateNoteSchema } from '../customerNotes/customerNote.validation.js';
import * as FileService from '../customerFiles/customerFile.service.js';
import { FILE_CATEGORIES } from '../customerFiles/customerFile.model.js';
import { discardUpload, receiveVaultFile } from '../vault/vault.storage.js';
import * as GroupService from './customerGroup.service.js';
import * as TimelineService from './customerTimeline.service.js';
import { assignGroupSchema, TimelineQuery, timelineQuerySchema } from './customer.validation.js';

const noteParams = z.object({ id: objectId, noteId: objectId });
const fileParams = z.object({ id: objectId, fileId: objectId });
const groupParams = z.object({ id: objectId, groupId: objectId });
const empty = z.literal('').transform(() => undefined);
/** Multipart text fields; checked after the file was received. */
const uploadFields = z.object({
  name: empty.or(z.string().trim().max(120)).optional(),
  category: z.enum(FILE_CATEGORIES).default('Other'),
  policyId: empty.or(objectId).optional(),
  documentDate: empty.or(z.string().date('Use YYYY-MM-DD')).optional(),
});
const contentQuery = z.object({ disposition: z.enum(['inline', 'attachment']).default('inline') });
const filesQuery = z.object({ policyId: objectId.optional() });
const leaveQuery = z.object({ movePolicies: z.enum(['true', 'false']).default('false') });

const p = (req: Request, key = 'id') => String(req.params[key]);
const userId = (req: Request) => new Types.ObjectId(req.auth!.sub);
const actor = (req: Request) => ({ userId: userId(req), role: req.membership!.role });

const router = Router();
const canRead = requirePermission('customers.read');
const canWrite = requirePermission('customers.update');
const canGroup = requirePermission('familyGroups.manage');

router.get('/:id/timeline', canRead, validate({ params: objectIdParam, query: timelineQuerySchema }), asyncHandler(async (req: Request, res: Response) => {
  const r = await TimelineService.timeline(p(req), validatedQuery<TimelineQuery>(req));
  ApiResponse.success(res, 'Activity', r.events, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
}));

router.post('/:id/notes', canRead, canWrite, validate({ params: objectIdParam, body: createNoteSchema }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.created(res, 'Note added', await NoteService.create(p(req), req.body, actor(req)));
}));
router.patch('/:id/notes/:noteId', canRead, canWrite, validate({ params: noteParams, body: updateNoteSchema }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Note saved', await NoteService.update(p(req), p(req, 'noteId'), req.body, actor(req)));
}));
router.delete('/:id/notes/:noteId', canRead, canWrite, validate({ params: noteParams }), asyncHandler(async (req: Request, res: Response) => {
  await NoteService.remove(p(req), p(req, 'noteId'), actor(req));
  ApiResponse.success(res, 'Note deleted');
}));
router.post('/:id/notes/:noteId/done', canRead, canWrite, validate({ params: noteParams }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Reminder completed', await NoteService.completeReminder(p(req), p(req, 'noteId'), actor(req)));
}));

router.get('/:id/files', canRead, validate({ params: objectIdParam, query: filesQuery }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Documents', await FileService.list(p(req), validatedQuery<z.infer<typeof filesQuery>>(req)));
}));
router.post('/:id/files', canRead, canWrite, validate({ params: objectIdParam }), receiveVaultFile, asyncHandler(async (req: Request, res: Response) => {
  try {
    const parsed = uploadFields.safeParse(req.body ?? {});
    if (!parsed.success) throw ApiError.badRequest(parsed.error.issues[0]?.message ?? 'Check the document details.', 'VALIDATION_FAILED');
    ApiResponse.created(res, 'Document uploaded', await FileService.upload(p(req), req.file!, parsed.data, actor(req)));
  } finally {
    await discardUpload(req);
  }
}));
router.get('/:id/files/:fileId/content', canRead, validate({ params: fileParams, query: contentQuery }), asyncHandler(async (req: Request, res: Response) => {
  const { content, mimeType, sizeBytes, fileName, etag } = await FileService.open(p(req), p(req, 'fileId'));
  await sendStoredDocument(req, res, { content, mimeType, sizeBytes, fileName, etag }, { disposition: validatedQuery<z.infer<typeof contentQuery>>(req).disposition });
}));
router.delete('/:id/files/:fileId', canRead, canWrite, validate({ params: fileParams }), asyncHandler(async (req: Request, res: Response) => {
  await FileService.remove(p(req), p(req, 'fileId'), actor(req));
  ApiResponse.success(res, 'Document deleted');
}));

router.post('/:id/group', canRead, canGroup, validate({ params: objectIdParam, body: assignGroupSchema }), asyncHandler(async (req: Request, res: Response) => {
  ApiResponse.success(res, 'Group saved', await GroupService.assign(p(req), req.body, userId(req)));
}));
router.delete('/:id/group/:groupId', canRead, canGroup, validate({ params: groupParams, query: leaveQuery }), asyncHandler(async (req: Request, res: Response) => {
  await GroupService.leave(p(req), p(req, 'groupId'), validatedQuery<z.infer<typeof leaveQuery>>(req).movePolicies === 'true', userId(req));
  ApiResponse.success(res, 'Removed from the group');
}));

export const customer360Routes = router;
