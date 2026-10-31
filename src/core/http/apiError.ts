/**
 * ApiError: the error type services throw for expected failures.
 *
 * Carries the HTTP status and an optional machine-readable `code` (e.g. SUBSCRIPTION_REQUIRED,
 * PLAN_LIMIT_REACHED) that the frontends switch on. error.middleware.ts turns it into the JSON
 * error response.
 */
export class ApiError extends Error {
  public statusCode: number;
  public errors?: unknown;
  /** Machine-readable code the frontend can switch on, e.g. SUBSCRIPTION_REQUIRED. */
  public code?: string;
  public isOperational: boolean;

  constructor(statusCode: number, message: string, errors?: unknown, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.errors = errors;
    this.code = code;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }

  /** Second argument: field errors (array/object from validation) or a machine-readable code (string). */
  static badRequest(message = 'Bad Request', errorsOrCode?: unknown) {
    if (typeof errorsOrCode === 'string') return new ApiError(400, message, undefined, errorsOrCode);
    return new ApiError(400, message, errorsOrCode);
  }

  static unauthorized(message = 'Unauthorized access', code?: string) {
    return new ApiError(401, message, undefined, code);
  }

  static paymentRequired(message = 'An active subscription is required', code = 'SUBSCRIPTION_REQUIRED') {
    return new ApiError(402, message, undefined, code);
  }

  static forbidden(message = 'Forbidden access', code?: string) {
    return new ApiError(403, message, undefined, code);
  }

  static notFound(message = 'Resource not found') {
    return new ApiError(404, message);
  }

  static conflict(message = 'Resource already exists', code?: string) {
    return new ApiError(409, message, undefined, code);
  }

  static internal(message = 'Internal server error') {
    return new ApiError(500, message);
  }

  static serviceUnavailable(message = 'Service temporarily unavailable', code?: string) {
    return new ApiError(503, message, undefined, code);
  }
}
