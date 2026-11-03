/**
 * validatedQuery(): the request query, typed as the output of the Zod schema that
 * validate({ query }) already applied on this route.
 *
 * Express types req.query as raw query-string data even after validate() has replaced it with
 * the parsed result, so controllers read it through this one helper instead of casting.
 * Only use it on routes that run validate({ query: schema }) for the same type T.
 */
import { Request } from 'express';

export const validatedQuery = <T>(req: Request): T => req.query as unknown as T;
