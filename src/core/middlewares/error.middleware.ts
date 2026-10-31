/**
 * Central Express error handler (registered last in app.ts).
 *
 * Maps ApiError, Mongoose cast/validation/duplicate-key errors and JWT errors to a JSON
 * `{ success: false, message, code?, errors? }` response.
 *
 * Production: every unexpected (5xx) error gets the same generic message, and database or
 * validation details are not echoed back; no stack traces, hostnames or values are sent.
 * Development/test: more detail (and the stack) for debugging.
 * Server-side logs use describeError() so MongoDB credentials are redacted.
 */
import { Request, Response, NextFunction, ErrorRequestHandler } from 'express';
import { ApiError } from '../http/apiError.js';
import { env } from '../../config/env.js';
import { describeError } from '../../config/redact.js';

const GENERIC_500 = 'Something went wrong. Please try again.';

export const errorHandler: ErrorRequestHandler = (err: Error | ApiError, req: Request, res: Response, _next: NextFunction): void => {
  const production = env.NODE_ENV === 'production';
  let statusCode = 500;
  let message = GENERIC_500;
  let errors: unknown = undefined;
  let code: string | undefined;

  const errObj = err as unknown as Record<string, unknown>;

  if (err instanceof ApiError) {
    statusCode = err.statusCode;
    message = err.message;
    errors = err.errors;
    code = err.code;
  } else if (errObj.name === 'CastError') {
    statusCode = 400;
    message = 'Invalid id or value.';
  } else if (errObj.code === 11000) {
    statusCode = 409;
    const field = Object.keys((errObj.keyPattern as Record<string, unknown>) || {}).filter((k) => k !== 'tenantId')[0] || 'field';
    message = production ? 'This record already exists.' : `Duplicate value entered for ${field}. Please use another value.`;
    code = 'DUPLICATE';
  } else if (errObj.name === 'ValidationError') {
    statusCode = 400;
    message = production ? 'Some fields are invalid.' : err.message;
  } else if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Invalid authentication token';
  } else if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Authentication token expired';
  } else if ((errObj.type as string) === 'entity.parse.failed') {
    statusCode = 400;
    message = 'Malformed JSON body.';
  } else if (!production && err instanceof Error) {
    message = err.message;
  }

  if (statusCode >= 500) {
    // Full detail stays on the server, with credentials redacted.
    console.error(`[Error] [${statusCode}] ${req.method} ${req.originalUrl.split('?')[0]} ${describeError(err)}`);
    if (!production && err.stack) console.error(err.stack.split('\n').slice(1, 6).join('\n'));
    if (production && !(err instanceof ApiError && err.statusCode === 503)) message = GENERIC_500;
  } else if (env.NODE_ENV === 'development' && statusCode !== 404) {
    console.warn(`[Warn] [${statusCode}] ${message}`);
  }

  res.status(statusCode).json({
    success: false,
    message,
    ...(code ? { code } : {}),
    ...(errors !== undefined ? { errors } : {}),
    ...(env.NODE_ENV === 'development' && statusCode >= 500 ? { stack: err.stack } : {}),
  });
};
