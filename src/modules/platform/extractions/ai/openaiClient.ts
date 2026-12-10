/**
 * The only code that calls OpenAI. Backend only: the key comes from OPENAI_API_KEY (never sent to
 * a browser, never logged, never part of an error message).
 *
 * - The address is OPENAI_BASE_URL (tests: a local mock only; the env rules refuse anything else
 *   when APP_ENV=test). The SDK's own retries are off; the worker decides about retries.
 * - Scanned PDFs: ONLY the verified first-12-page copy is attached (the caller passes its bytes and
 *   their SHA-256, which is checked here again before anything is sent). Copies larger than
 *   AI_MAX_FILE_BYTES are refused up front as AI_FILE_TOO_LARGE.
 * - Errors become safe codes (AiError): retryable ones (timeout, rate limit, 5xx, network) and final
 *   ones. Neither the prompt, the document nor the reply is logged.
 */
import crypto from 'node:crypto';
import OpenAI from 'openai';
import { env } from '../../../../config/env.js';

/** OpenAI accepts PDF inputs well below its request limit at this size; larger copies are refused. */
export const AI_MAX_FILE_BYTES = 20 * 1024 * 1024;

export type AiErrorCode = 'AI_TIMEOUT' | 'AI_UNAVAILABLE' | 'AI_FILE_TOO_LARGE' | 'AI_CONFIG_ERROR' | 'AI_REQUEST_REJECTED' | 'AI_INVALID_RESPONSE' | 'AI_ABORTED';
export class AiError extends Error {
  /** Safe diagnostic for server logs only (OpenAI status + error code, e.g. "401 expired_secret_key"); never the key or the document. */
  constructor(readonly code: AiErrorCode, readonly retryable = false, readonly detail = '') {
    super(code);
  }
}

export interface AiRequest {
  prompt: string;
  model: string;
  /** The limited copy only, with its expected SHA-256. */
  pdf?: { bytes: Buffer; sha256: string } | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const toAiError = (error: unknown): AiError => {
  if (error instanceof AiError) return error;
  if (error instanceof OpenAI.APIUserAbortError) return new AiError('AI_ABORTED');
  if (error instanceof OpenAI.APIConnectionTimeoutError) return new AiError('AI_TIMEOUT', true);
  if (error instanceof OpenAI.APIConnectionError) return new AiError('AI_UNAVAILABLE', true);
  if (error instanceof OpenAI.APIError) {
    const status = error.status ?? 0;
    const code = String((error as { code?: unknown }).code ?? '');
    const message = String(error.message ?? '');
    if (status === 413 || (status === 400 && (/file_too_large|context_length_exceeded|string_above_max_length|request_too_large/.test(code) || /too large|maximum .*(size|length)|exceeds/i.test(message)))) return new AiError('AI_FILE_TOO_LARGE');
    if (status === 401 || status === 403) return new AiError('AI_CONFIG_ERROR', false, `OpenAI ${status} ${code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60) || 'unauthorized'}`);
    if (status === 429 || status >= 500) return new AiError('AI_UNAVAILABLE', true);
    return new AiError('AI_REQUEST_REJECTED');
  }
  if ((error as { name?: string })?.name === 'AbortError') return new AiError('AI_ABORTED');
  return new AiError('AI_UNAVAILABLE', true);
};

/** Sends one extraction request; returns the raw JSON text of the reply. */
export const readPolicyWithAi = async ({ prompt, model, pdf, signal, timeoutMs }: AiRequest): Promise<string> => {
  if (!env.OPENAI_API_KEY) throw new AiError('AI_CONFIG_ERROR', false, 'OPENAI_API_KEY is not set');
  if (pdf) {
    if (pdf.bytes.length > AI_MAX_FILE_BYTES) throw new AiError('AI_FILE_TOO_LARGE');
    // The bytes about to leave are exactly the verified limited copy.
    if (crypto.createHash('sha256').update(pdf.bytes).digest('hex') !== pdf.sha256) throw new AiError('AI_REQUEST_REJECTED');
  }
  const client = new OpenAI({ apiKey: env.OPENAI_API_KEY, baseURL: env.OPENAI_BASE_URL, maxRetries: 0, timeout: timeoutMs ?? env.OPENAI_REQUEST_TIMEOUT_MS });
  const content: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [{ type: 'text', text: prompt }];
  if (pdf) content.push({ type: 'file', file: { filename: 'policy-first-pages.pdf', file_data: `data:application/pdf;base64,${pdf.bytes.toString('base64')}` } });
  try {
    const reply = await client.chat.completions.create(
      { model, messages: [{ role: 'user', content }], temperature: 0, max_tokens: 3000, response_format: { type: 'json_object' } },
      { signal }
    );
    const text = reply.choices?.[0]?.message?.content;
    if (!text) throw new AiError('AI_INVALID_RESPONSE', true);
    return text;
  } catch (error) {
    throw toAiError(error);
  }
};
