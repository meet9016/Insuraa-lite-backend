/**
 * Zod schemas for customer notes. followUpDate / followUpTime are India time.
 */
import { z } from 'zod';
import { objectId } from '../../../core/validation/common.js';
import { NOTE_TYPES } from './customerNote.model.js';

const content = z.string().trim().min(1, 'Write the note').max(4000);
const type = z.enum(NOTE_TYPES);
const attachmentIds = z.array(objectId).max(10);

export const createNoteSchema = z
  .object({
    type: type.default('General'),
    content,
    policyId: objectId.nullable().optional(),
    followUpDate: z.string().date('Use YYYY-MM-DD').optional(),
    followUpTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24-hour)').optional(),
    attachmentIds: attachmentIds.optional(),
  })
  .strict();
export const updateNoteSchema = z.object({ type: type.optional(), content: content.optional(), attachmentIds: attachmentIds.optional() }).strict();

export type CreateNoteInput = z.infer<typeof createNoteSchema>;
export type UpdateNoteInput = z.infer<typeof updateNoteSchema>;
