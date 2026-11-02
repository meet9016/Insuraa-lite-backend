/**
 * Extraction failure codes: the message the user sees, and whether the AI credit is refunded.
 *
 * Refunded: failures of our infrastructure, our PDF processing or the OpenAI service (including a
 * valid 12-page copy that is too large for OpenAI). Not refunded: the user's file is invalid,
 * corrupt, encrypted or unsupported, or the user cancelled after processing began.
 */
export interface FailureInfo {
  message: string;
  refund: boolean;
}

export const FAILURES: Record<string, FailureInfo> = {
  PDF_ENCRYPTED: { message: 'This PDF is password-protected or encrypted. Remove the protection and upload it again.', refund: false },
  PDF_CORRUPT: { message: 'This file could not be read as a PDF. It may be damaged.', refund: false },
  PDF_NO_PAGES: { message: 'This PDF has no pages to read.', refund: false },
  PDF_LIMIT_FAILED: { message: 'The PDF could not be prepared for reading. Your credit was refunded.', refund: true },
  PDF_TIMEOUT: { message: 'Preparing this PDF took too long. Your credit was refunded.', refund: true },
  PDF_PROCESSING_FAILED: { message: 'The PDF could not be processed. Your credit was refunded.', refund: true },
  AI_TIMEOUT: { message: 'The AI took too long to respond. Your credit was refunded. Please try again.', refund: true },
  AI_UNAVAILABLE: { message: 'The AI service is not available right now. Your credit was refunded. Please try again later.', refund: true },
  AI_FILE_TOO_LARGE: { message: 'The first pages of this PDF are too large for the AI to read (often a very high-resolution scan). Your credit was refunded. Try a smaller scan.', refund: true },
  AI_CONFIG_ERROR: { message: 'AI extraction is not configured correctly. Your credit was refunded. Please contact support.', refund: true },
  AI_REQUEST_REJECTED: { message: 'The AI service refused the request. Your credit was refunded.', refund: true },
  AI_INVALID_RESPONSE: { message: 'The AI did not return readable policy data. Your credit was refunded. Please try again.', refund: true },
  FILE_UNAVAILABLE: { message: 'The uploaded file is no longer available (the server restarted). Your credit was refunded. Please upload it again.', refund: true },
  FILE_INTEGRITY_FAILED: { message: 'The uploaded file changed while waiting and was not processed. Your credit was refunded. Please upload it again.', refund: true },
  JOB_TIMEOUT: { message: 'Processing took too long. Your credit was refunded. Please try again.', refund: true },
  JOB_RECOVERY_LIMIT: { message: 'Processing was interrupted too many times. Your credit was refunded. Please try again.', refund: true },
  INTERNAL_ERROR: { message: 'Something went wrong while processing. Your credit was refunded.', refund: true },
};

export const failureFor = (code: string): FailureInfo => FAILURES[code] ?? FAILURES.INTERNAL_ERROR;
