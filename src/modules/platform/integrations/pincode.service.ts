/**
 * Indian pincode lookup for registration addresses (PINCODE_PROVIDER).
 *
 * - india-post: India Post's public API (PINCODE_API_URL, no key). Returns the post offices for a
 *   pincode, from which the app fills city (district), state and country; the user may edit the
 *   city. 5-second timeout. When the service can't be reached, lookup() returns 'unavailable' and
 *   registration falls back to the format check only.
 * - disabled: format check only.
 * Tests replace the lookup with setPincodeLookup() so they never call the internet.
 */
import { env } from '../../../config/env.js';

export const PINCODE = /^[1-9][0-9]{5}$/;

export interface PincodeInfo {
  pincode: string;
  /** Suggested city (the district of the first post office). */
  city: string;
  state: string;
  country: string;
  /** Post office names and districts, for the user to choose from. */
  places: { name: string; district: string; state: string }[];
}

export type PincodeLookup = (pincode: string) => Promise<PincodeInfo | 'not_found' | 'unavailable'>;

const indiaPost: PincodeLookup = async (pincode) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${env.PINCODE_API_URL.replace(/\/+$/, '')}/${pincode}`, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) return 'unavailable';
    const body = (await res.json()) as { Status?: string; PostOffice?: { Name?: string; District?: string; State?: string; Country?: string }[] | null }[];
    const first = Array.isArray(body) ? body[0] : undefined;
    if (!first || first.Status !== 'Success' || !first.PostOffice?.length) return 'not_found';
    const places = first.PostOffice.filter((p) => p.District && p.State).map((p) => ({ name: String(p.Name ?? ''), district: String(p.District), state: String(p.State) }));
    if (!places.length) return 'not_found';
    return { pincode, city: places[0].district, state: places[0].state, country: first.PostOffice[0].Country ?? 'India', places };
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
};

let lookup: PincodeLookup = env.PINCODE_PROVIDER === 'india-post' ? indiaPost : async () => 'unavailable';

/** Tests: replace the lookup (null restores the configured one). */
export const setPincodeLookup = (next: PincodeLookup | null): void => {
  lookup = next ?? (env.PINCODE_PROVIDER === 'india-post' ? indiaPost : async () => 'unavailable');
};

export class PincodeService {
  static async lookup(pincode: string): Promise<PincodeInfo | 'not_found' | 'unavailable'> {
    if (!PINCODE.test(pincode)) return 'not_found';
    return lookup(pincode);
  }
}
