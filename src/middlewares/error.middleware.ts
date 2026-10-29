import { Request, Response, NextFunction, ErrorRequestHandler } from 'express';
import { ApiError } from '../utils/apiError.js';
import { env } from '../config/env.js';

export const errorHandler: ErrorRequestHandler = (
  err: Error | ApiError,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  let statusCode = 500;
  let message = 'Internal Server Error';
  let errors: unknown = undefined;

  const errObj = err as unknown as Record<string, unknown>;

  if (err instanceof ApiError) {
    statusCode = err.statusCode;
    message = err.message;
    errors = err.errors;
  } else if (errObj.name === 'CastError') {
    statusCode = 400;
    message = `Resource not found with invalid id: ${errObj.value}`;
  } else if (errObj.code === 11000) {
    statusCode = 409;
    const field = Object.keys((errObj.keyValue as Record<string, unknown>) || {})[0] || 'field';
    message = `Duplicate value entered for ${field}. Please use another value.`;
  } else if (errObj.name === 'ValidationError') {
    statusCode = 400;
    message = err.message;
  } else if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Invalid authentication token';
  } else if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Authentication token expired';
  } else if (err instanceof Error) {
    message = err.message;
  }

  // Log server errors (500+) with full stack trace; log non-404 client errors as warnings
  if (statusCode >= 500) {
    console.error(`[Error] [${statusCode}] ${message}`, err.stack || err);
  } else if (env.NODE_ENV === 'development' && statusCode !== 404) {
    console.warn(`[Warn] [${statusCode}] ${message}`);
  }

  res.status(statusCode).json({
    success: false,
    message,
    ...(errors !== undefined ? { errors } : {}),
    ...(env.NODE_ENV === 'development' ? { stack: err.stack } : {}),
  });
};
