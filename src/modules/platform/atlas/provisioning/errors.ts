/**
 * Provisioning failures.
 *
 * ProvisioningError carries a safe UPPER_SNAKE code (shown in Super Admin), whether it is worth
 * retrying automatically, whether it means "no free capacity", and, for Atlas failures, Atlas's own
 * reason (HTTP status, Atlas error code, which call). Never messages, secrets or connection strings.
 *
 * classify() turns any thrown error into a ProvisioningError:
 *   no capacity          -> capacity (job waits; never a paid tier)
 *   Atlas 429/5xx/timeout -> retryable
 *   network to the client database -> retryable
 *   anything else        -> not retryable (job goes to FAILED_NEEDS_REVIEW)
 */
import { describeError } from '../../../../config/redact.js';
import { TenantIdentityError } from '../../../../core/db/tenantDatabase.js';
import { AtlasApiError } from '../atlasClient.js';
import { OrganizationConfigError } from '../atlasClientFactory.js';

export class ProvisioningError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly capacity = false,
    /** Atlas's reason when the failure came from an Atlas call. */
    readonly atlas?: { status?: number; code?: string; operation?: string }
  ) {
    super(code);
    this.name = 'ProvisioningError';
  }
}

export const classify = (error: unknown): ProvisioningError => {
  if (error instanceof ProvisioningError) return error;
  if (error instanceof OrganizationConfigError) return new ProvisioningError(error.code, false);
  if (error instanceof AtlasApiError) {
    const atlas = { status: error.details.status, code: error.details.atlasErrorCode?.replace(/[^A-Z0-9_]/g, '_').slice(0, 80), operation: error.details.operation };
    if (error.code === 'ATLAS_CAPACITY') return new ProvisioningError('ATLAS_CAPACITY', false, true, atlas);
    return new ProvisioningError(error.code, error.retryable, false, atlas);
  }
  if (error instanceof TenantIdentityError) return new ProvisioningError('TENANT_IDENTITY_MISMATCH', false);
  const name = (error as Error)?.name ?? '';
  if (/MongoNetwork|MongoServerSelection|ECONN|ETIMEDOUT/i.test(`${name} ${(error as Error)?.message ?? ''}`)) return new ProvisioningError('TRANSIENT_DATABASE_ERROR', true);
  console.error(`Provisioning step failed unexpectedly: ${describeError(error)}`);
  return new ProvisioningError('STEP_FAILED', false);
};

/** A code safe to store and show (UPPER_SNAKE, at most 63 characters). */
export const safeCode = (code: string) => code.replace(/[^A-Z0-9_]/g, '_').slice(0, 63);
