/**
 * The only way the Drive provider talks to Google (or the localhost fake): one guarded fetch.
 *
 * Before anything leaves the server it checks:
 * 1. the compliance gate (off / compliance pending refuse every call),
 * 2. the address is one of the configured endpoints (no other host can be reached),
 * 3. the call is not a sharing call: Insuraa never creates, lists or changes Drive permissions,
 *    never asks for a public link, and never sets a file's sharing fields.
 * Then it applies a timeout and maps network failures to DriveError (retryable).
 */
import { DriveError } from './driveErrors.js';
import { DriveGate } from './driveGate.js';

/** Paths and fields that would share a file; refused whatever the caller wants. */
const SHARING_PATH = /\/(permissions|drives\/[^/]+\/permissions)(\/|\?|$)/i;
const SHARING_FIELDS = /"(permissions|anyoneWithLink|webViewLink|webContentLink|sharingUser|writersCanShare|viewersCanCopyContent|copyRequiresWriterPermission|role|type)"\s*:/;

export interface GatedFetchOptions {
  gate: DriveGate;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}

const bodyText = (body: RequestInit['body']): string | null => {
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  return null;
};

/** Refuses sharing calls. Metadata JSON parts of multipart uploads are checked too. */
export const assertNotSharing = (url: string, init: RequestInit, metadataJson?: string): void => {
  const u = new URL(url);
  if (SHARING_PATH.test(u.pathname)) throw new DriveError('DRIVE_FORBIDDEN_OPERATION', 'Insuraa never changes Google Drive sharing.');
  const fields = u.searchParams.get('fields') ?? '';
  if (/webViewLink|webContentLink|permissions/i.test(fields)) throw new DriveError('DRIVE_FORBIDDEN_OPERATION', 'Insuraa never asks Google Drive for sharing links.');
  for (const text of [bodyText(init.body), metadataJson ?? null]) {
    if (text && text.trim().startsWith('{') && SHARING_FIELDS.test(text)) throw new DriveError('DRIVE_FORBIDDEN_OPERATION', 'Insuraa never sets Google Drive sharing fields.');
  }
};

export const gatedFetch = async (opts: GatedFetchOptions, url: string, init: RequestInit, metadataJson?: string): Promise<Response> => {
  opts.gate.assertCallsAllowed();
  opts.gate.assertUrl(url);
  assertNotSharing(url, init, metadataJson);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    return await opts.fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new DriveError('DRIVE_TIMEOUT', 'Google did not answer in time.', { retryable: true });
    throw new DriveError('DRIVE_NETWORK', 'Could not reach Google.', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
};
