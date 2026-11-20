/**
 * Request validation middleware built on Zod.
 *
 * Routes call validate({ body, query, params }) so controllers receive already-checked,
 * typed input. Unknown body keys are stripped by Zod, which is what stops a client
 * from sending its own `tenantId`. Failures become a 400 ApiError (code VALIDATION_FAILED) with
 * per-field messages worded for people: { field: 'owner.email', message: 'Enter a valid email.' }.
 */
import { Request, Response, NextFunction } from 'express';
import { ZodTypeAny, ZodError, ZodIssue } from 'zod';
import { ApiError } from '../http/apiError.js';

interface ValidationSchema {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
}

const words = (path: PropertyKey[]) => {
  const last = [...path].reverse().find((p): p is string => typeof p === 'string');
  if (!last) return 'This field';
  const text = last.replace(/Paise$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** Zod's default wording ("Invalid input: expected string, received undefined", ...) is for developers. */
const ZOD_DEFAULT = /^(Required|Invalid|Expected|Too (small|big)|String must|Number must|Array must|Unrecognized)/i;

/**
 * Messages written in our schemas ("Enter the first name") are kept as they are; Zod's own
 * defaults are replaced by short sentences naming the field.
 */
const friendly = (issue: ZodIssue): string => {
  if (!ZOD_DEFAULT.test(issue.message)) return issue.message;
  const label = words(issue.path);
  switch (issue.code) {
    case 'invalid_type':
      return /received (undefined|null)/i.test(issue.message) || issue.input === undefined || issue.input === null ? `${label} is required.` : `${label} is not valid.`;
    case 'invalid_value':
    case 'invalid_union':
      return `${label}: choose one of the allowed options.`;
    case 'invalid_format':
      return `${label} is not in a valid format.`;
    case 'unrecognized_keys':
      return 'The request contains fields that are not allowed.';
    case 'too_small':
      return issue.origin === 'string' && Number(issue.minimum) <= 1 ? `${label} is required.` : `${label} is too short or too small.`;
    case 'too_big':
      return `${label} is too long or too large.`;
    default:
      return `${label} is not valid.`;
  }
};

/** Zod issues as the API's `errors` list: { field, message } with messages for people. */
export const toFieldErrors = (issues: ZodIssue[]) => issues.map((issue) => ({ field: issue.path.join('.'), message: friendly(issue) }));

export const VALIDATION_MESSAGE = 'Some details are missing or invalid.';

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
        next(new ApiError(400, VALIDATION_MESSAGE, toFieldErrors(error.issues), 'VALIDATION_FAILED'));
      } else {
        next(error);
      }
    }
  };
};
