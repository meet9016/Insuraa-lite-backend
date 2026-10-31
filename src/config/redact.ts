/**
 * Helpers that keep credentials out of logs and error messages.
 *
 * redactMongoCredentials() replaces the user:password part of any MongoDB URI inside a text.
 * describeError() turns an unknown error into "Name: message" with credentials redacted and
 * no stack or driver internals. Used by config/database.ts.
 */

const MONGO_CREDENTIALS = /(mongodb(?:\+srv)?:\/\/)[^@\s/]+@/gi;

/** Replaces user:password in every MongoDB URI found in the text. */
export const redactMongoCredentials = (text: string): string => text.replace(MONGO_CREDENTIALS, '$1<credentials>@');

/** A short, credential-free description of an error for logs. */
export const describeError = (error: unknown): string => {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const suffix = typeof code === 'string' || typeof code === 'number' ? ` (code ${code})` : '';
    return `${error.name}: ${redactMongoCredentials(error.message)}${suffix}`;
  }
  return 'Unknown error';
};
