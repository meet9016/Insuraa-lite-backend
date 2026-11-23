/**
 * Extraction failure codes: the message the user sees, and what happens next.
 *
 * refund: every failure gives the credit back, because a credit is only spent once a usable result
 * has been saved as a draft (including a file that turns out to be corrupt or password-protected).
 * retryable: the same uploaded file can be read again, as a new job with a new credit. Not for files
 * that can never work or are gone: those have to be uploaded again.
 */
export interface FailureInfo {
  message: string;
  refund: boolean;
  retryable: boolean;
}

export const FAILURES: Record<string, FailureInfo> = {
  PDF_ENCRYPTED: { message: 'This PDF is password-protected or encrypted. Your credit was refunded. Remove the protection and upload it again.', refund: true, retryable: false },
  PDF_CORRUPT: { message: 'This file could not be read as a PDF. It may be damaged. Your credit was refunded.', refund: true, retryable: false },
  PDF_NO_PAGES: { message: 'This PDF has no pages to read. Your credit was refunded.', refund: true, retryable: false },
  PDF_LIMIT_FAILED: { message: 'The PDF could not be prepared for reading. Your credit was refunded.', refund: true, retryable: true },
  PDF_TIMEOUT: { message: 'Preparing this PDF took too long. Your credit was refunded.', refund: true, retryable: true },
  PDF_PROCESSING_FAILED: { message: 'The PDF could not be processed. Your credit was refunded.', refund: true, retryable: true },
  AI_TIMEOUT: { message: 'The AI took too long to respond. Your credit was refunded. Please try again.', refund: true, retryable: true },
  AI_UNAVAILABLE: { message: 'The AI service is not available right now. Your credit was refunded. Please try again later.', refund: true, retryable: true },
  AI_FILE_TOO_LARGE: { message: 'The first pages of this PDF are too large for the AI to read (often a very high-resolution scan). Your credit was refunded. Try a smaller scan.', refund: true, retryable: false },
  AI_CONFIG_ERROR: { message: 'AI extraction is not configured correctly. Your credit was refunded. Please contact support.', refund: true, retryable: true },
  AI_REQUEST_REJECTED: { message: 'The AI service refused the request. Your credit was refunded.', refund: true, retryable: true },
  AI_INVALID_RESPONSE: { message: 'The AI did not return readable policy data. Your credit was refunded. Please try again.', refund: true, retryable: true },
  DRAFT_SAVE_FAILED: { message: 'The reading could not be saved. Your credit was refunded. Please try again.', refund: true, retryable: true },
  FILE_UNAVAILABLE: { message: 'The uploaded file is no longer available (the server restarted). Your credit was refunded. Please upload it again.', refund: true, retryable: false },
  FILE_INTEGRITY_FAILED: { message: 'The uploaded file changed while waiting and was not processed. Your credit was refunded. Please upload it again.', refund: true, retryable: false },
  JOB_TIMEOUT: { message: 'Processing took too long. Your credit was refunded. Please try again.', refund: true, retryable: true },
  JOB_RECOVERY_LIMIT: { message: 'Processing was interrupted too many times. Your credit was refunded. Please try again.', refund: true, retryable: true },
  INTERNAL_ERROR: { message: 'Something went wrong while processing. Your credit was refunded.', refund: true, retryable: true },
};

export const failureFor = (code: string): FailureInfo => FAILURES[code] ?? FAILURES.INTERNAL_ERROR;
