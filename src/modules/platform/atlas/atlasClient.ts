/**
 * Atlas Administration API v2 client (service-account OAuth). Used only by the provisioning
 * worker. Tests and local development point it at the mock server in src/dev/mockAtlasServer.ts.
 *
 * Auth: POST {origin}/api/oauth/token with Basic(clientId:secret), grant_type=client_credentials.
 * The 1-hour token is cached until 60 s before expiry and fetched again on a 401 (once).
 *
 * Reliability:
 * - every request has a timeout;
 * - 429 is retried after Retry-After (or exponential backoff with jitter), for any method;
 * - 5xx, timeouts and network errors are retried only for GET/PATCH/DELETE. POSTs are not
 *   retried here because a create may have succeeded; the worker retries them with an
 *   idempotency check (look up by name first);
 * - errors become AtlasApiError with a safe code (ATLAS_*), the HTTP status and Atlas's own
 *   errorCode. Error text never contains the token, the secret or request bodies.
 *
 * Safety guards (enforced on every request, not just in the helpers):
 * - FREE TIER ONLY: a cluster create body must describe exactly one M0 region config
 *   (providerName TENANT). Cluster updates (PATCH), tenantUpgrade and flex endpoints are refused.
 * - Network: access-list entries must be single IPv4 /32 addresses; never 0.0.0.0/0.
 * - Protected organization: projects can't be created in PROTECTED_ATLAS_ORG_IDS.
 * Responses are validated with zod; an unexpected shape is ATLAS_INVALID_RESPONSE.
 */
import { z } from 'zod';
import { checkCidr, PROTECTED_ATLAS_ORG_IDS } from '../../../config/env.schema.js';

export const ATLAS_ERROR_CODES = [
  'ATLAS_UNAUTHORIZED',
  'ATLAS_FORBIDDEN',
  'ATLAS_NOT_FOUND',
  'ATLAS_CONFLICT',
  'ATLAS_BAD_REQUEST',
  'ATLAS_CAPACITY',
  'ATLAS_RATE_LIMITED',
  'ATLAS_UNAVAILABLE',
  'ATLAS_TIMEOUT',
  'ATLAS_NETWORK',
  'ATLAS_INVALID_RESPONSE',
  'ATLAS_GUARD_REFUSED',
] as const;
export type AtlasErrorCode = (typeof ATLAS_ERROR_CODES)[number];

/**
 * Atlas errorCodes treated as "no free capacity". NOT VERIFIED against real Atlas responses:
 * confirm and adjust during the approved live M0 test. Unknown codes are handled as
 * ATLAS_BAD_REQUEST (job goes to review), never as a reason to try a paid tier.
 */
export const CAPACITY_ERROR_CODES = new Set(['NO_CAPACITY', 'OUT_OF_CAPACITY', 'TENANT_CLUSTER_LIMIT_REACHED', 'MAX_GROUPS_PER_ORG_EXCEEDED']);

export class AtlasApiError extends Error {
  constructor(
    readonly code: AtlasErrorCode,
    message: string,
    readonly details: { status?: number; atlasErrorCode?: string; retryable: boolean; retryAfterMs?: number; operation?: string } = { retryable: false }
  ) {
    super(message);
    this.name = 'AtlasApiError';
  }
  get retryable() {
    return this.details.retryable;
  }
}

// ---------------- response schemas (fields Insuraa uses) ----------------

const hex24 = z.string().regex(/^[0-9a-f]{24}$/);
const projectSchema = z.object({
  id: hex24,
  name: z.string(),
  orgId: hex24,
  tags: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
});
export type AtlasProjectInfo = z.infer<typeof projectSchema>;

const clusterSchema = z.object({
  name: z.string(),
  stateName: z.string(),
  mongoDBVersion: z.string().optional(),
  connectionStrings: z.object({ standard: z.string().optional(), standardSrv: z.string().optional() }).optional(),
  replicationSpecs: z.array(z.unknown()).optional(),
});
export type AtlasClusterInfo = z.infer<typeof clusterSchema>;

// Projects listed by GET /orgs/{orgId}/groups (orgId may be omitted: the list is scoped to the org).
const orgProjectListSchema = z.object({
  results: z.array(
    z.object({
      id: hex24,
      name: z.string(),
      orgId: hex24.optional(),
      tags: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
    })
  ),
  totalCount: z.number().optional(),
});

const dbUserSchema = z.object({ username: z.string(), databaseName: z.string().optional() });
const tokenSchema = z.object({ access_token: z.string().min(10), expires_in: z.number().positive(), token_type: z.string() });
const errorBodySchema = z.object({ errorCode: z.string().optional(), error: z.number().optional(), reason: z.string().optional() }).passthrough();

// ---------------- free-tier guard ----------------

/** Builds the only cluster body Insuraa ever sends: one M0 replica set on the shared tier. */
export const buildFreeClusterBody = (name: string, regionName: string, backingProviderName: 'AWS' | 'GCP' | 'AZURE' = 'AWS') => ({
  name,
  clusterType: 'REPLICASET',
  replicationSpecs: [
    {
      regionConfigs: [
        {
          providerName: 'TENANT',
          backingProviderName,
          regionName,
          priority: 7,
          electableSpecs: { instanceSize: 'M0' },
        },
      ],
    },
  ],
  terminationProtectionEnabled: false,
});

/** Throws unless the body describes exactly one free M0 region config and nothing paid. */
export const assertFreeTierClusterBody = (body: unknown): void => {
  const refuse = (why: string) => {
    throw new AtlasApiError('ATLAS_GUARD_REFUSED', `Refused cluster request: ${why}. Only free M0 clusters are allowed.`);
  };
  const b = body as { replicationSpecs?: { regionConfigs?: Record<string, unknown>[] }[]; [k: string]: unknown } | null;
  if (!b || typeof b !== 'object') return refuse('missing body');
  for (const forbidden of ['providerSettings', 'diskSizeGB', 'autoScaling', 'backupEnabled', 'numShards', 'biConnector']) {
    if (forbidden in b) refuse(`field ${forbidden} is not allowed`);
  }
  const specs = b.replicationSpecs;
  if (!Array.isArray(specs) || specs.length !== 1) return refuse('exactly one replication spec is required');
  const configs = specs[0]?.regionConfigs;
  if (!Array.isArray(configs) || configs.length !== 1) return refuse('exactly one region config is required');
  const rc = configs[0] as { providerName?: unknown; electableSpecs?: { instanceSize?: unknown }; readOnlySpecs?: unknown; analyticsSpecs?: unknown; autoScaling?: unknown };
  if (rc.providerName !== 'TENANT') refuse('providerName must be TENANT');
  if (rc.electableSpecs?.instanceSize !== 'M0') refuse('instanceSize must be M0');
  if (rc.readOnlySpecs || rc.analyticsSpecs || rc.autoScaling) refuse('extra node specs are not allowed');
};

const guardRequest = (method: string, path: string, body: unknown): void => {
  const p = path.split('?')[0];
  if (/tenantUpgrade|flexClusters|serverless|\/processes\/|:pause|:resume/i.test(p)) {
    throw new AtlasApiError('ATLAS_GUARD_REFUSED', 'Refused: this Atlas endpoint is not allowed (free-first policy).');
  }
  if (/\/clusters(\/|$)/.test(p)) {
    if (method === 'PATCH' || method === 'PUT') throw new AtlasApiError('ATLAS_GUARD_REFUSED', 'Refused: clusters are never modified or upgraded.');
    if (method === 'POST') assertFreeTierClusterBody(body);
  }
  if (/\/accessList$/.test(p) && method === 'POST') {
    const entries = Array.isArray(body) ? body : [];
    if (entries.length === 0) throw new AtlasApiError('ATLAS_GUARD_REFUSED', 'Refused: empty access list request.');
    for (const e of entries as { cidrBlock?: string; ipAddress?: string }[]) {
      const cidr = e.cidrBlock ?? (e.ipAddress ? `${e.ipAddress}/32` : '');
      if (checkCidr(cidr) !== null) throw new AtlasApiError('ATLAS_GUARD_REFUSED', 'Refused: access list entries must be single IPv4 /32 addresses (never 0.0.0.0/0).');
    }
  }
  if (p === '/groups' && method === 'POST') {
    const orgId = (body as { orgId?: string })?.orgId;
    if (!orgId || PROTECTED_ATLAS_ORG_IDS.includes(orgId)) throw new AtlasApiError('ATLAS_GUARD_REFUSED', 'Refused: projects cannot be created in this organization.');
  }
};

// ---------------- client ----------------

export interface AtlasClientOptions {
  /** e.g. https://cloud.mongodb.com/api/atlas/v2 (or the local mock). */
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Retries after the first attempt (default 3). */
  maxRetries?: number;
  retryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (event: { kind: 'retry' | 'token'; method?: string; path?: string; status?: number; attempt?: number }) => void;
}

const V2023 = '2023-01-01';
const V_CLUSTERS = '2024-10-23';
const IDEMPOTENT = new Set(['GET', 'PATCH', 'DELETE', 'PUT']);

export class AtlasClient {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: AtlasClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBaseMs = opts.retryBaseMs ?? 1000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private get origin(): string {
    return new URL(this.opts.baseUrl).origin;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') throw new AtlasApiError('ATLAS_TIMEOUT', 'Atlas request timed out.', { retryable: true });
      throw new AtlasApiError('ATLAS_NETWORK', 'Could not reach the Atlas API.', { retryable: true });
    } finally {
      clearTimeout(timer);
    }
  }

  private async accessToken(force = false): Promise<string> {
    if (!force && this.token && this.token.expiresAt > Date.now()) return this.token.value;
    const basic = Buffer.from(`${this.opts.clientId}:${this.opts.clientSecret}`).toString('base64');
    const res = await this.fetchWithTimeout(`${this.origin}/api/oauth/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: 'grant_type=client_credentials',
    });
    if (res.status === 401 || res.status === 400) throw new AtlasApiError('ATLAS_UNAUTHORIZED', 'Atlas rejected the service-account credentials.', { status: res.status, retryable: false });
    if (!res.ok) throw new AtlasApiError(res.status === 429 ? 'ATLAS_RATE_LIMITED' : 'ATLAS_UNAVAILABLE', 'Could not obtain an Atlas access token.', { status: res.status, retryable: true });
    const parsed = tokenSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new AtlasApiError('ATLAS_INVALID_RESPONSE', 'Unexpected token response from Atlas.');
    this.token = { value: parsed.data.access_token, expiresAt: Date.now() + Math.max(0, parsed.data.expires_in - 60) * 1000 };
    this.opts.onEvent?.({ kind: 'token' });
    return this.token.value;
  }

  private async classify(res: Response): Promise<AtlasApiError> {
    const body = errorBodySchema.safeParse(await res.json().catch(() => ({})));
    const atlasErrorCode = body.success ? body.data.errorCode : undefined;
    const status = res.status;
    const retryAfterHeader = Number(res.headers.get('retry-after'));
    const retryAfterMs = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader * 1000 : undefined;
    const base = { status, atlasErrorCode };
    if (atlasErrorCode && CAPACITY_ERROR_CODES.has(atlasErrorCode)) return new AtlasApiError('ATLAS_CAPACITY', 'Atlas reports no available capacity.', { ...base, retryable: false });
    if (status === 401) return new AtlasApiError('ATLAS_UNAUTHORIZED', 'Atlas rejected the access token.', { ...base, retryable: false });
    if (status === 403) return new AtlasApiError('ATLAS_FORBIDDEN', 'The service account is not allowed to do this.', { ...base, retryable: false });
    if (status === 404) return new AtlasApiError('ATLAS_NOT_FOUND', 'Atlas resource not found.', { ...base, retryable: false });
    if (status === 409) return new AtlasApiError('ATLAS_CONFLICT', 'Atlas resource already exists or is busy.', { ...base, retryable: false });
    if (status === 429) return new AtlasApiError('ATLAS_RATE_LIMITED', 'Atlas rate limit reached.', { ...base, retryable: true, retryAfterMs });
    if (status >= 500) return new AtlasApiError('ATLAS_UNAVAILABLE', 'Atlas is temporarily unavailable.', { ...base, retryable: true, retryAfterMs });
    return new AtlasApiError('ATLAS_BAD_REQUEST', 'Atlas rejected the request.', { ...base, retryable: false });
  }

  /** One API call with guards, auth, timeout, retries and error classification. */
  async request<T>(method: string, path: string, options: { body?: unknown; version?: string; schema?: z.ZodType<T> } = {}): Promise<T | null> {
    guardRequest(method, path, options.body);
    const version = options.version ?? V2023;
    const url = `${this.opts.baseUrl.replace(/\/+$/, '')}${path}`;
    let reauthenticated = false;

    for (let attempt = 0; ; attempt++) {
      let error: AtlasApiError;
      try {
        const token = await this.accessToken();
        const res = await this.fetchWithTimeout(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: `application/vnd.atlas.${version}+json`,
            ...(options.body !== undefined ? { 'Content-Type': `application/vnd.atlas.${version}+json` } : {}),
          },
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        });
        if (res.ok) {
          if (res.status === 204) return null;
          const json = await res.json().catch(() => null);
          if (!options.schema) return json as T;
          const parsed = options.schema.safeParse(json);
          if (!parsed.success) throw new AtlasApiError('ATLAS_INVALID_RESPONSE', `Unexpected response shape from Atlas (${method} ${path.split('/').slice(0, 3).join('/')}).`);
          return parsed.data;
        }
        error = await this.classify(res);
        // Which call failed, with IDs masked (e.g. "GET /groups/byName/<name>"); never bodies or tokens.
        error.details.operation = `${method} ${path.split('?')[0].replace(/[0-9a-f]{24}/g, ':id')}`.slice(0, 120);
        if (error.code === 'ATLAS_UNAUTHORIZED' && !reauthenticated) {
          reauthenticated = true;
          this.token = null;
          await this.accessToken(true);
          attempt--;
          continue;
        }
      } catch (e) {
        if (!(e instanceof AtlasApiError)) throw new AtlasApiError('ATLAS_NETWORK', 'Unexpected error calling Atlas.', { retryable: false });
        error = e;
      }

      const mayRetry = error.retryable && (error.code === 'ATLAS_RATE_LIMITED' || IDEMPOTENT.has(method)) && attempt < this.maxRetries;
      if (!mayRetry) throw error;
      const backoff = Math.min(30_000, this.retryBaseMs * 2 ** attempt) + Math.floor(Math.random() * this.retryBaseMs);
      const delay = Math.max(error.details.retryAfterMs ?? 0, backoff);
      this.opts.onEvent?.({ kind: 'retry', method, path: path.split('?')[0], status: error.details.status, attempt: attempt + 1 });
      await this.sleep(delay);
    }
  }

  // ---------------- operations ----------------

  /**
   * Finds a project by exact name in one organization by listing that organization's projects.
   * Used by provisioning instead of getProjectByName(): real Atlas answers a by-name lookup of a
   * project that does not exist (yet) with 401 NOT_IN_GROUP, not 404, so that lookup can't tell
   * "not created yet" from "not allowed". Reads at most 5 pages of 500 projects.
   */
  async findProjectInOrganization(orgId: string, name: string): Promise<AtlasProjectInfo | null> {
    return (await this.findInOrganization(orgId, (p) => p.name === name)) ?? null;
  }

  /**
   * Finds a project by ID in one organization (same listing as above). Used when Atlas refuses a
   * direct GET /groups/:id with 401/403: real Atlas answers that way for a project that was already
   * deleted, so the listing tells "gone" (null) from "really not allowed" (the listing fails too).
   */
  async findProjectInOrganizationById(orgId: string, projectId: string): Promise<AtlasProjectInfo | null> {
    const found = await this.findInOrganization(orgId, (p) => p.id === projectId);
    // Not all projects could be read: never conclude "gone" from a partial list.
    if (found === undefined) throw new AtlasApiError('ATLAS_INVALID_RESPONSE', 'Too many projects in the organization to confirm this project is gone.');
    return found;
  }

  /** The match, null when the whole organization was read without one, undefined when it has too many projects to read. */
  private async findInOrganization(orgId: string, match: (p: { id: string; name: string }) => boolean): Promise<AtlasProjectInfo | null | undefined> {
    for (let page = 1; page <= 5; page++) {
      const list = (await this.request('GET', `/orgs/${encodeURIComponent(orgId)}/groups?itemsPerPage=500&pageNum=${page}&includeCount=true`, { schema: orgProjectListSchema }))!;
      const hit = list.results.find(match);
      if (hit) return { id: hit.id, name: hit.name, orgId: hit.orgId ?? orgId, tags: hit.tags };
      if (list.results.length < 500 || (list.totalCount !== undefined && page * 500 >= list.totalCount)) return null;
    }
    return undefined;
  }

  /** Not used by provisioning (see findProjectInOrganization). */
  async getProjectByName(name: string): Promise<AtlasProjectInfo | null> {
    try {
      return await this.request('GET', `/groups/byName/${encodeURIComponent(name)}`, { schema: projectSchema });
    } catch (e) {
      if (e instanceof AtlasApiError && e.code === 'ATLAS_NOT_FOUND') return null;
      throw e;
    }
  }

  /** The project with this ID (organization, name, tags), or null when Atlas no longer has it. */
  async getProject(projectId: string): Promise<AtlasProjectInfo | null> {
    try {
      return await this.request('GET', `/groups/${encodeURIComponent(projectId)}`, { schema: projectSchema });
    } catch (e) {
      if (e instanceof AtlasApiError && e.code === 'ATLAS_NOT_FOUND') return null;
      throw e;
    }
  }

  async createProject(input:{ orgId: string; name: string; tags: Record<string, string> }): Promise<AtlasProjectInfo> {
    const body = { name: input.name, orgId: input.orgId, withDefaultAlertsSettings: false, tags: Object.entries(input.tags).map(([key, value]) => ({ key, value })) };
    return (await this.request('POST', '/groups', { body, schema: projectSchema }))!;
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.request('DELETE', `/groups/${projectId}`);
  }

  async createFreeCluster(projectId: string, input: { name: string; regionName: string; backingProviderName?: 'AWS' | 'GCP' | 'AZURE' }): Promise<AtlasClusterInfo> {
    const body = buildFreeClusterBody(input.name, input.regionName, input.backingProviderName);
    return (await this.request('POST', `/groups/${projectId}/clusters`, { body, version: V_CLUSTERS, schema: clusterSchema }))!;
  }

  async getCluster(projectId: string, name: string): Promise<AtlasClusterInfo | null> {
    try {
      return await this.request('GET', `/groups/${projectId}/clusters/${encodeURIComponent(name)}`, { version: V_CLUSTERS, schema: clusterSchema });
    } catch (e) {
      if (e instanceof AtlasApiError && e.code === 'ATLAS_NOT_FOUND') return null;
      throw e;
    }
  }

  async deleteCluster(projectId: string, name: string): Promise<void> {
    await this.request('DELETE', `/groups/${projectId}/clusters/${encodeURIComponent(name)}`, { version: V_CLUSTERS });
  }

  /** A user with readWrite on ONE database, usable on ONE cluster only. */
  async createDatabaseUser(projectId: string, input: { username: string; password: string; databaseName: string; clusterName: string }): Promise<void> {
    await this.request('POST', `/groups/${projectId}/databaseUsers`, {
      body: {
        groupId: projectId,
        databaseName: 'admin',
        username: input.username,
        password: input.password,
        roles: [{ databaseName: input.databaseName, roleName: 'readWrite' }],
        scopes: [{ name: input.clusterName, type: 'CLUSTER' }],
      },
      schema: dbUserSchema,
    });
  }

  async updateDatabaseUserPassword(projectId: string, username: string, password: string): Promise<void> {
    await this.request('PATCH', `/groups/${projectId}/databaseUsers/admin/${encodeURIComponent(username)}`, { body: { password }, schema: dbUserSchema });
  }

  async deleteDatabaseUser(projectId: string, username: string): Promise<void> {
    await this.request('DELETE', `/groups/${projectId}/databaseUsers/admin/${encodeURIComponent(username)}`);
  }

  async addAccessListEntries(projectId: string, cidrs: string[], comment: string): Promise<void> {
    await this.request('POST', `/groups/${projectId}/accessList`, { body: cidrs.map((cidrBlock) => ({ cidrBlock, comment })) });
  }
}
