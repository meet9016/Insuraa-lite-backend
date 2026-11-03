/**
 * Builds AtlasClient instances for registered organizations and manages the ONE organization this
 * environment provisions into (ATLAS_ORG_ID).
 *
 * - getAtlasClient(org): one cached client per organization, using its own service account
 *   (client ID from the registry, secret decrypted from its Credential). The base URL is
 *   ATLAS_API_BASE_URL, which env validation restricts to cloud.mongodb.com (PROVISIONING_MODE=atlas,
 *   after explicit approval) or localhost (mock). Refuses when PROVISIONING_MODE=off.
 * - ensureEnvOrganization(): registers ATLAS_ORG_ID with its service account if it isn't yet; if it
 *   is, re-encrypts the stored secret (and client ID) when .env holds a different one, e.g. after a
 *   secret rotation. Values are compared in constant time and never logged. Idempotent.
 * - requireConfiguredOrganization(): the registry record of ATLAS_ORG_ID, checked to be registered,
 *   in this environment, not protected, not disabled and linked to the configured service account.
 *   Provisioning and cleanup use only this organization; there is no fallback to another one.
 * - setAtlasClientFactory(): lets tests inject a client.
 */
import crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { PROTECTED_ATLAS_ORG_IDS } from '../../../config/env.schema.js';
import { AtlasClient } from './atlasClient.js';
import { AtlasOrganization, IAtlasOrganization, organizationCredentialOwner } from './atlasOrganization.model.js';
import * as AtlasRegistryService from './atlasRegistry.service.js';
import * as CredentialService from '../credentials/credential.service.js';
import * as AuditService from '../audit/audit.service.js';

type Factory = (org: Pick<IAtlasOrganization, '_id' | 'atlasOrgId' | 'serviceAccountClientId'>) => Promise<AtlasClient>;

const cache = new Map<string, AtlasClient>();

const defaultFactory: Factory = async (org) => {
  if (env.PROVISIONING_MODE === 'off') throw new Error('Provisioning is disabled (PROVISIONING_MODE=off).');
  const key = org._id.toString();
  const cached = cache.get(key);
  if (cached) return cached;
  const secret = await AtlasRegistryService.revealOrganizationSecret(org._id);
  if (!org.serviceAccountClientId || !secret) throw new Error('Organization has no service-account credentials.');
  const client = new AtlasClient({
    baseUrl: env.ATLAS_API_BASE_URL,
    clientId: org.serviceAccountClientId,
    clientSecret: secret,
    retryBaseMs: Math.min(1000, env.PROVISIONING_RETRY_BASE_MS),
    timeoutMs: env.ATLAS_HTTP_TIMEOUT_MS,
    onEvent: (e) => {
      if (e.kind === 'retry') console.warn(`⏳ Atlas ${e.method} ${e.path} retry ${e.attempt} (status ${e.status ?? 'n/a'})`);
    },
  });
  cache.set(key, client);
  return client;
};

let factory: Factory = defaultFactory;

export const getAtlasClient = (org: Pick<IAtlasOrganization, '_id' | 'atlasOrgId' | 'serviceAccountClientId'>) => factory(org);

export const setAtlasClientFactory = (next: Factory | null): void => {
  factory = next ?? defaultFactory;
  cache.clear();
};

/** Why the configured organization can't be used (a safe UPPER_SNAKE code). */
export class OrganizationConfigError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'OrganizationConfigError';
  }
}

const sameSecret = (a: string, b: string) =>
  crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

/**
 * Registers ATLAS_ORG_ID, or brings its stored service account up to date with .env.
 * Returns what happened (never any value).
 */
export const ensureEnvOrganization = async (): Promise<'not-configured' | 'registered' | 'unchanged' | 'credentials-updated'> => {
  const atlasOrgId = env.ATLAS_ORG_ID;
  const clientId = env.ATLAS_SERVICE_ACCOUNT_CLIENT_ID;
  const secret = env.ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET;
  if (!atlasOrgId || !clientId || !secret) return 'not-configured';
  if (PROTECTED_ATLAS_ORG_IDS.includes(atlasOrgId)) throw new OrganizationConfigError('ORGANIZATION_PROTECTED');

  const org = await AtlasOrganization.findOne({ atlasOrgId });
  if (!org) {
    try {
      await AtlasRegistryService.registerOrganization(
        { atlasOrgId, name: `insuraa-${env.APP_ENV}-default`, serviceAccountClientId: clientId, serviceAccountSecret: secret },
        { kind: 'system', id: 'env-configuration' }
      );
      return 'registered';
    } catch (error) {
      if (!/already registered/.test((error as Error).message)) throw error;
      return ensureEnvOrganization(); // registered concurrently: check its credentials instead
    }
  }
  if (org.environment !== env.APP_ENV) throw new OrganizationConfigError('ORGANIZATION_ENVIRONMENT_MISMATCH');

  const context = { ownerId: organizationCredentialOwner(org._id), purpose: 'atlas-service-account-secret' as const };
  // A stored secret that can't be decrypted (e.g. after an encryption-key change) is replaced too.
  const stored = await CredentialService.reveal(context).catch(() => null);
  const secretChanged = !stored || !sameSecret(stored, secret);
  const clientIdChanged = org.serviceAccountClientId !== clientId;
  if (!secretChanged && !clientIdChanged && org.credentialId) return 'unchanged';

  const saved = await CredentialService.store(context, secret);
  org.credentialId = saved.id;
  org.serviceAccountClientId = clientId;
  await org.save();
  cache.delete(org._id.toString());
  await AuditService.record({
    actor: { kind: 'system', id: 'env-configuration' },
    action: 'atlas.organization.credentials_updated',
    resourceType: 'AtlasOrganization',
    resourceId: org._id.toString(),
    // Key names avoid "secret"/"credential" (the audit redactor would mask them); values are booleans.
    metadata: { serviceAccountRotated: secretChanged, clientIdChanged },
  });
  return 'credentials-updated';
};

/**
 * The organization every provisioning and cleanup step must use: exactly ATLAS_ORG_ID.
 * Throws OrganizationConfigError when it is not configured, protected, not registered, in another
 * environment, disabled, or not linked to the configured service account.
 */
export const requireConfiguredOrganization = async (): Promise<IAtlasOrganization> => {
  const atlasOrgId = env.ATLAS_ORG_ID;
  if (!atlasOrgId) throw new OrganizationConfigError('ORGANIZATION_NOT_CONFIGURED');
  if (PROTECTED_ATLAS_ORG_IDS.includes(atlasOrgId)) throw new OrganizationConfigError('ORGANIZATION_PROTECTED');
  const org = await AtlasOrganization.findOne({ atlasOrgId }).lean();
  if (!org) throw new OrganizationConfigError('ORGANIZATION_NOT_REGISTERED');
  if (org.environment !== env.APP_ENV) throw new OrganizationConfigError('ORGANIZATION_ENVIRONMENT_MISMATCH');
  if (org.status === 'DISABLED') throw new OrganizationConfigError('ORGANIZATION_DISABLED');
  if (!org.credentialId || !org.serviceAccountClientId) throw new OrganizationConfigError('ORGANIZATION_NO_CREDENTIAL');
  if (org.serviceAccountClientId !== env.ATLAS_SERVICE_ACCOUNT_CLIENT_ID) throw new OrganizationConfigError('ORGANIZATION_CREDENTIAL_MISMATCH');
  return org as IAtlasOrganization;
};

/** The configured organization, after checking that `organizationId` (from a job or project) is it. */
export const requireOrganizationIsConfigured = async (organizationId: unknown): Promise<IAtlasOrganization> => {
  const org = await requireConfiguredOrganization();
  if (!organizationId || String(organizationId) !== org._id.toString()) throw new OrganizationConfigError('ORGANIZATION_MISMATCH');
  return org;
};
