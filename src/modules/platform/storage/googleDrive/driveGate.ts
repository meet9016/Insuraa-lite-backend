/**
 * The gate in front of every Google Drive and Google OAuth call.
 *
 * Note (docs/GOOGLE-DRIVE-COMPLIANCE.md): Google's Drive API Terms do not allow "Backup of user or app
 * content from a developer's app or project to Drive" without Google's express prior written
 * consent, and the Workspace developer policy forbids using multiple accounts to bypass Drive
 * account limitations (one Google account per agency here; no rotation).
 *
 * - mode 'off' (default): every call is refused (DRIVE_DISABLED).
 * - mode 'mock': calls go ONLY to a localhost fake Drive (development and tests; never production).
 * - mode 'live': calls go to Google's fixed endpoints once the environment records the approval
 *   (GOOGLE_DRIVE_COMPLIANCE_APPROVED=true and GOOGLE_DRIVE_APPROVAL_REFERENCE); otherwise refused
 *   (DRIVE_COMPLIANCE_PENDING). Switched on by the owner on 2026-12-10.
 *   LIVE_DRIVE_CALLS_ENABLED_IN_CODE=false is the emergency stop: it blocks every live call.
 */
import { DriveError } from './driveErrors.js';

/** Emergency stop for live Google calls: set to false to block every one of them. */
export const LIVE_DRIVE_CALLS_ENABLED_IN_CODE = true;

export const GOOGLE_ENDPOINTS = {
  api: 'https://www.googleapis.com',
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
} as const;

export type DriveMode = 'off' | 'mock' | 'live';

export interface DriveGateConfig {
  mode: DriveMode;
  complianceApproved: boolean;
  approvalReference?: string | null;
  /** mock: base URL of the fake Drive (localhost only). */
  mockBaseUrl?: string | null;
}

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class DriveGate {
  constructor(private readonly config: DriveGateConfig) {
    if (config.mode === 'mock') {
      if (!config.mockBaseUrl) throw new DriveError('DRIVE_MISCONFIGURED', 'The mock Drive address is not configured.');
      if (!LOCAL.has(new URL(config.mockBaseUrl).hostname)) throw new DriveError('DRIVE_MISCONFIGURED', 'The mock Drive must run on localhost.');
    }
  }

  get mode(): DriveMode {
    return this.config.mode;
  }

  /** True only when a call may actually be made. */
  get callsAllowed(): boolean {
    if (this.config.mode === 'mock') return true;
    if (this.config.mode === 'live') return LIVE_DRIVE_CALLS_ENABLED_IN_CODE && this.config.complianceApproved && !!this.config.approvalReference;
    return false;
  }

  /** Throws unless calls may be made. Called before every request, so nothing leaves the server otherwise. */
  assertCallsAllowed(): void {
    if (this.config.mode === 'off') throw new DriveError('DRIVE_DISABLED', 'Google Drive storage is turned off.');
    if (!this.callsAllowed) throw new DriveError('DRIVE_COMPLIANCE_PENDING', "Google Drive storage waits for Google's written approval of this use case.");
  }

  /** Where requests go: the localhost fake in mock mode, Google's fixed endpoints otherwise. */
  endpoints(): typeof GOOGLE_ENDPOINTS | { api: string; authorize: string; token: string; revoke: string } {
    if (this.config.mode === 'mock') {
      const base = this.config.mockBaseUrl!.replace(/\/+$/, '');
      return { api: base, authorize: `${base}/o/oauth2/v2/auth`, token: `${base}/token`, revoke: `${base}/revoke` };
    }
    return GOOGLE_ENDPOINTS;
  }

  /** Every URL a request is about to use must be one of the configured endpoints' origins. */
  assertUrl(url: string): void {
    const origin = new URL(url).origin;
    const allowed = new Set(Object.values(this.endpoints()).map((u) => new URL(u).origin));
    if (!allowed.has(origin)) throw new DriveError('DRIVE_FORBIDDEN_OPERATION', 'Request to an unexpected address refused.');
    if (this.config.mode === 'mock' && !LOCAL.has(new URL(url).hostname)) throw new DriveError('DRIVE_FORBIDDEN_OPERATION', 'Mock mode may only call localhost.');
  }
}
