/**
 * Builds the Drive gate and OAuth client settings from the environment (config/env.ts).
 * The other googleDrive modules take these as arguments and never read the environment, so they can
 * be tested with explicit settings.
 */
import { env } from '../../../../config/env.js';
import { DriveGate } from './driveGate.js';
import { OAuthClientConfig } from './driveOAuth.js';

export const driveGateFromEnv = () =>
  new DriveGate({
    mode: env.GOOGLE_DRIVE_STORAGE_MODE,
    complianceApproved: env.GOOGLE_DRIVE_COMPLIANCE_APPROVED,
    approvalReference: env.GOOGLE_DRIVE_APPROVAL_REFERENCE ?? null,
    mockBaseUrl: env.GOOGLE_DRIVE_API_BASE_URL ?? null,
  });

/** null until the OAuth client is configured. */
export const oauthClientFromEnv = (): OAuthClientConfig | null =>
  env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET && env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI
    ? { clientId: env.GOOGLE_OAUTH_CLIENT_ID, clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET, redirectUri: env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI }
    : null;
