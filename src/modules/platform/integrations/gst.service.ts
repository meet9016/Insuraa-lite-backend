/**
 * GST number verification for registration (provider chosen by GST_VERIFICATION_PROVIDER).
 *
 * - dev-accept: development and tests only (refused in production by env validation). Checks the
 *   GSTIN's format and its check digit, nothing more (no government lookup).
 * - disabled: a GST number can't be verified, so registrations that enter one are refused with
 *   GST_VERIFICATION_UNAVAILABLE (leaving GST empty still works).
 * A real provider is added by implementing GstVerifier; none is connected yet and no credentials
 * are invented.
 */
import { env } from '../../../config/env.js';

export interface GstResult {
  valid: boolean;
  /** Legal business name, when the provider returns one. */
  legalName?: string | null;
  /** True when this was only a format/check-digit check (dev-accept). */
  formatOnly: boolean;
}

export interface GstVerifier {
  readonly name: string;
  readonly available: boolean;
  verify(gstin: string): Promise<GstResult>;
}

const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The GSTIN check digit (base-36, weights alternating 1 and 2). */
export const gstinCheckDigit = (first14: string): string => {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
};

export const isValidGstin = (gstin: string): boolean => GSTIN.test(gstin) && gstinCheckDigit(gstin.slice(0, 14)) === gstin[14];

class DevAcceptVerifier implements GstVerifier {
  readonly name = 'dev-accept';
  readonly available = true;
  async verify(gstin: string): Promise<GstResult> {
    return { valid: isValidGstin(gstin), legalName: null, formatOnly: true };
  }
}

class DisabledVerifier implements GstVerifier {
  readonly name = 'disabled';
  readonly available = false;
  async verify(): Promise<GstResult> {
    throw new Error('GST verification is not configured.');
  }
}

let verifier: GstVerifier = env.GST_VERIFICATION_PROVIDER === 'dev-accept' ? new DevAcceptVerifier() : new DisabledVerifier();

/** Tests: swap the verifier. */
export const setGstVerifier = (next: GstVerifier): void => {
  verifier = next;
};

/** Whether GST numbers can be verified right now (the configured verifier is available). */
export const isAvailable = (): boolean => verifier.available;

export const verify = (gstin: string): Promise<GstResult> => verifier.verify(gstin.toUpperCase().trim());
