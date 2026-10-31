/**
 * Request validation middleware built on Zod.
 *
 * Routes call validate({ body, query, params }) so controllers receive already-checked,
 * typed input. Unknown body keys are stripped by Zod, which is what stops a client
 * from sending its own `tenantId`. Failures become a 400 ApiError with per-field messages.
 */
import { Request, Response, NextFunction } from 'express';
import { ZodTypeAny, ZodError } from 'zod';
import { ApiError } from '../http/apiError.js';

interface ValidationSchema {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
}

export const validate = (schema: ValidationSchema) => {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (schema.body) {
        req.body = await schema.body.parseAsync(req.body);
      }
      // Express 5 makes req.query and req.params getters, so redefine them instead of assigning.
      if (schema.query) {
        const query = await schema.query.parseAsync(req.query);
        Object.defineProperty(req, 'query', { value: query, writable: true, configurable: true });
      }
      if (schema.params) {
        const params = await schema.params.parseAsync(req.params);
        Object.defineProperty(req, 'params', { value: params, writable: true, configurable: true });
      }
      next();
    } catch (error) {
      if (error instanceof ZodError) {
        const formattedErrors = error.issues.map((err) => ({
          field: err.path.join('.'),
          message: err.message,
        }));
        next(new ApiError(400, 'Validation Failed', formattedErrors));
      } else {
        next(error);
      }
    }
  };
};
