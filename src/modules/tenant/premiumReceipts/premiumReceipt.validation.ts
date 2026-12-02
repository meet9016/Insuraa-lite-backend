/**
 * Zod schemas for premium receipts. Amounts are whole paise.
 */
import { z } from 'zod';
import { RECEIPT_MODES } from './premiumReceipt.model.js';

const day = z.string().date('Use YYYY-MM-DD');

export const recordReceiptSchema = z
  .object({
    dueDate: day,
    amountPaise: z.number().int().min(1, 'Enter the amount').max(1e13),
    paidOn: day,
    mode: z.enum(RECEIPT_MODES),
    reference: z.string().trim().max(80).optional(),
    note: z.string().trim().max(500).optional(),
    /** Made by the form once, so sending it twice records one receipt. */
    requestId: z.string().uuid(),
  })
  .strict();
export const voidReceiptSchema = z.object({ reason: z.string().trim().min(3, 'Give a reason').max(300) }).strict();

export type RecordReceiptInput = z.infer<typeof recordReceiptSchema>;
