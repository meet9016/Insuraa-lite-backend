/**
 * Mock Atlas Administration API for automated tests and local development (never production,
 * never part of the build: it lives under tests/). Implements the subset Insuraa's AtlasClient
 * uses, following the documented request/response shapes:
 *   POST /api/oauth/token (Basic auth, client_credentials)
 *   GET  /api/atlas/v2/orgs/:orgId/groups (paginated), GET /groups/byName/:name, GET /groups/:id,
 *   POST /groups, DELETE /groups/:id
 *   POST /groups/:id/clusters, GET/DELETE /groups/:id/clusters/:name
 *   POST /groups/:id/databaseUsers, PATCH/DELETE /groups/:id/databaseUsers/admin/:username
 *   POST /groups/:id/accessList
 *
 * Every "M0 cluster" is a real, auth-enabled local mongod (mongodb-memory-server), and database
 * users are really created on it with readWrite on one database. So tenant isolation is tested
 * against real MongoDB authorization, not a simulation. Clusters become IDLE after
 * `clusterReadyAfterPolls` GETs. Like real Atlas, cluster deletion is asynchronous: DELETE puts the
 * cluster in DELETING and it disappears after `clusterDeleteAfterPolls` GETs; deleting a project that
 * still has a cluster returns 409. `dropProjectTags = true` makes new projects lose their tags (to
 * test ownership checks). Paid tiers are rejected.
 *
 * Failure injection (inject()) can make an operation return a status/errorCode (e.g. 429 with
 * Retry-After, 503, 400 NO_CAPACITY) or hang longer than the client timeout. `requests` records
 * method, path and Accept version (never bodies or secrets) for assertions.
 */
import express, { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';

export type MockOp = 'token' | 'getProject' | 'listOrgProjects' | 'getProjectById' | 'createProject' | 'deleteProject' | 'createCluster' | 'getCluster' | 'deleteCluster' | 'createDbUser' | 'updateDbUser' | 'deleteDbUser' | 'accessList';

export interface MockFailure {
  op: MockOp;
  status?: number;
  errorCode?: string;
  retryAfterSeconds?: number;
  /** Respond only after this delay (to trigger client timeouts). */
  delayMs?: number;
  /** How many times to fail (default 1). */
  times?: number;
}

interface MockCluster {
  name: string;
  groupId: string;
  stateName: 'CREATING' | 'IDLE' | 'DELETING';
  polls: number;
  deletePolls: number;
  server?: MongoMemoryServer;
  instanceSize: string;
}

export interface MockAtlasOptions {
  clientId: string;
  clientSecret: string;
  orgIds: string[];
  clusterReadyAfterPolls?: number;
  /** GETs after a DELETE before the cluster is gone (default 2; 0 = immediately). */
  clusterDeleteAfterPolls?: number;
  port?: number;
}

const ROOT_USER = 'mockroot';

export class MockAtlas {
  readonly projects = new Map<string, { id: string; name: string; orgId: string; tags: { key: string; value: string }[] }>();
  readonly clusters = new Map<string, MockCluster>(); // key: groupId/name
  readonly accessLists = new Map<string, { cidrBlock: string; comment?: string }[]>();
  readonly dbUsers = new Map<string, Set<string>>(); // groupId -> usernames
  readonly requests: { method: string; path: string; version?: string; status: number }[] = [];
  readonly clusterBodies: unknown[] = [];
  /** When true, projects created from now on keep no tags (Atlas "losing" them). */
  dropProjectTags = false;
  /** Like real Atlas: a by-name lookup of an unknown project answers 401 NOT_IN_GROUP, not 404. */
  byNameUnknownAs401 = false;
  private readonly tokens = new Set<string>();
  private failures: MockFailure[] = [];
  private server?: Server;
  private readonly rootPassword = crypto.randomBytes(12).toString('hex');
  url = '';

  constructor(private readonly opts: MockAtlasOptions) {}

  inject(...failures: MockFailure[]) {
    this.failures.push(...failures.map((f) => ({ times: 1, ...f })));
  }
  clearFailures() {
    this.failures = [];
  }
  /** Rotates the service-account secret (old tokens stay valid until they expire, as in Atlas). */
  setClientSecret(secret: string) {
    this.opts.clientSecret = secret;
  }
  /** Invalidates all issued tokens (the client must fetch a new one on 401). */
  expireTokens() {
    this.tokens.clear();
  }

  private takeFailure(op: MockOp): MockFailure | undefined {
    const f = this.failures.find((x) => x.op === op && (x.times ?? 1) > 0);
    if (f) f.times = (f.times ?? 1) - 1;
    return f;
  }

  private async maybeFail(op: MockOp, res: Response): Promise<boolean> {
    const f = this.takeFailure(op);
    if (!f) return false;
    if (f.delayMs) await new Promise((r) => setTimeout(r, f.delayMs));
    if (!f.status) return false;
    if (f.retryAfterSeconds) res.setHeader('Retry-After', String(f.retryAfterSeconds));
    res.status(f.status).json({ error: f.status, errorCode: f.errorCode ?? 'MOCK_FAILURE', reason: 'Injected failure', detail: 'Injected by the test.' });
    return true;
  }

  /** Root connection string for a cluster (tests only: to inspect or tamper with tenant data). */
  rootUri(groupId: string, name: string): string {
    const c = this.clusters.get(`${groupId}/${name}`);
    if (!c?.server) throw new Error('cluster not running');
    return c.server.getUri().replace('mongodb://', `mongodb://${ROOT_USER}:${this.rootPassword}@`);
  }

  private async rootClient(c: MockCluster): Promise<MongoClient> {
    return MongoClient.connect(c.server!.getUri(), { auth: { username: ROOT_USER, password: this.rootPassword }, authSource: 'admin' });
  }

  async start(): Promise<string> {
    const app = express();
    app.use(express.json({ type: ['application/json', 'application/*+json'] }));
    app.use(express.urlencoded({ extended: false }));
    app.use((req, res, next) => {
      res.on('finish', () => this.requests.push({ method: req.method, path: req.path, version: req.get('accept')?.match(/vnd\.atlas\.([\d-]+)/)?.[1], status: res.statusCode }));
      next();
    });

    app.post('/api/oauth/token', async (req, res) => {
      if (await this.maybeFail('token', res)) return;
      const auth = req.get('authorization') ?? '';
      const [id, secret] = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString().split(':');
      if (id !== this.opts.clientId || secret !== this.opts.clientSecret || req.body?.grant_type !== 'client_credentials') {
        return res.status(401).json({ error: 'invalid_client' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      this.tokens.add(token);
      res.json({ access_token: token, expires_in: 3600, token_type: 'Bearer' });
    });

    const api = express.Router();
    api.use((req: Request, res: Response, next: NextFunction) => {
      const token = (req.get('authorization') ?? '').replace(/^Bearer /, '');
      if (!this.tokens.has(token)) return res.status(401).json({ error: 401, errorCode: 'UNAUTHORIZED', reason: 'Unauthorized' });
      if (!/application\/vnd\.atlas\.\d{4}-\d{2}-\d{2}\+json/.test(req.get('accept') ?? '')) return res.status(406).json({ error: 406, errorCode: 'INVALID_VERSION' });
      next();
    });

    api.get('/orgs/:orgId/groups', async (req, res) => {
      if (await this.maybeFail('listOrgProjects', res)) return;
      if (!this.opts.orgIds.includes(req.params.orgId)) return res.status(404).json({ error: 404, errorCode: 'ORG_NOT_FOUND' });
      const all = [...this.projects.values()].filter((p) => p.orgId === req.params.orgId);
      const per = Math.min(500, Number(req.query.itemsPerPage ?? 100));
      const page = Math.max(1, Number(req.query.pageNum ?? 1));
      res.json({ results: all.slice((page - 1) * per, page * per), totalCount: all.length });
    });

    api.get('/groups/byName/:name', async (req, res) => {
      if (await this.maybeFail('getProject', res)) return;
      const p = [...this.projects.values()].find((x) => x.name === req.params.name);
      if (!p && this.byNameUnknownAs401) return res.status(401).json({ error: 401, errorCode: 'NOT_IN_GROUP', reason: 'Unauthorized' });
      if (!p) return res.status(404).json({ error: 404, errorCode: 'GROUP_NAME_NOT_FOUND' });
      res.json(p);
    });

    api.get('/groups/:id', async (req, res) => {
      if (await this.maybeFail('getProjectById', res)) return;
      const p = this.projects.get(req.params.id);
      if (!p) return res.status(404).json({ error: 404, errorCode: 'GROUP_NOT_FOUND' });
      res.json(p);
    });

    api.post('/groups', async (req, res) => {
      if (await this.maybeFail('createProject', res)) return;
      const { name, orgId, tags } = req.body ?? {};
      if (!this.opts.orgIds.includes(orgId)) return res.status(404).json({ error: 404, errorCode: 'ORG_NOT_FOUND' });
      if ([...this.projects.values()].some((p) => p.name === name && p.orgId === orgId)) return res.status(409).json({ error: 409, errorCode: 'GROUP_ALREADY_EXISTS' });
      const id = crypto.randomBytes(12).toString('hex');
      const project = { id, name, orgId, tags: Array.isArray(tags) && !this.dropProjectTags ? tags : [] };
      this.projects.set(id, project);
      res.status(200).json({ ...project, clusterCount: 0, created: new Date().toISOString() });
    });

    api.delete('/groups/:id', async (req, res) => {
      if (await this.maybeFail('deleteProject', res)) return;
      if (!this.projects.has(req.params.id)) return res.status(404).json({ error: 404, errorCode: 'GROUP_NOT_FOUND' });
      if ([...this.clusters.values()].some((c) => c.groupId === req.params.id)) return res.status(409).json({ error: 409, errorCode: 'CANNOT_CLOSE_GROUP_ACTIVE_ATLAS_CLUSTERS' });
      this.projects.delete(req.params.id);
      res.status(204).end();
    });

    api.post('/groups/:id/clusters', async (req, res) => {
      if (await this.maybeFail('createCluster', res)) return;
      if (!this.projects.has(req.params.id)) return res.status(404).json({ error: 404, errorCode: 'GROUP_NOT_FOUND' });
      this.clusterBodies.push(req.body);
      const rc = req.body?.replicationSpecs?.[0]?.regionConfigs?.[0];
      if (rc?.providerName !== 'TENANT' || rc?.electableSpecs?.instanceSize !== 'M0') {
        return res.status(400).json({ error: 400, errorCode: 'MOCK_ONLY_SUPPORTS_M0' });
      }
      const name = String(req.body.name);
      const key = `${req.params.id}/${name}`;
      if (this.clusters.has(key)) return res.status(409).json({ error: 409, errorCode: 'DUPLICATE_CLUSTER_NAME' });
      if ([...this.clusters.values()].some((c) => c.groupId === req.params.id)) {
        return res.status(400).json({ error: 400, errorCode: 'CANNOT_CREATE_MORE_THAN_ONE_FREE_CLUSTER' });
      }
      const cluster: MockCluster = { name, groupId: req.params.id, stateName: 'CREATING', polls: 0, deletePolls: 0, instanceSize: 'M0' };
      this.clusters.set(key, cluster);
      cluster.server = await MongoMemoryServer.create({ auth: { enable: true, customRootName: ROOT_USER, customRootPwd: this.rootPassword } });
      res.status(201).json(this.clusterView(cluster));
    });

    api.get('/groups/:id/clusters/:name', async (req, res) => {
      if (await this.maybeFail('getCluster', res)) return;
      const key = `${req.params.id}/${req.params.name}`;
      const c = this.clusters.get(key);
      if (!c) return res.status(404).json({ error: 404, errorCode: 'CLUSTER_NOT_FOUND' });
      if (c.stateName === 'DELETING' && ++c.deletePolls >= (this.opts.clusterDeleteAfterPolls ?? 2)) {
        await this.removeCluster(key, c);
        return res.status(404).json({ error: 404, errorCode: 'CLUSTER_NOT_FOUND' });
      }
      c.polls++;
      if (c.stateName === 'CREATING' && c.polls >= (this.opts.clusterReadyAfterPolls ?? 1)) c.stateName = 'IDLE';
      res.json(this.clusterView(c));
    });

    api.delete('/groups/:id/clusters/:name', async (req, res) => {
      if (await this.maybeFail('deleteCluster', res)) return;
      const key = `${req.params.id}/${req.params.name}`;
      const c = this.clusters.get(key);
      if (!c) return res.status(404).json({ error: 404, errorCode: 'CLUSTER_NOT_FOUND' });
      if ((this.opts.clusterDeleteAfterPolls ?? 2) === 0) await this.removeCluster(key, c);
      else c.stateName = 'DELETING';
      res.status(202).end();
    });

    api.post('/groups/:id/databaseUsers', async (req, res) => {
      if (await this.maybeFail('createDbUser', res)) return;
      const { username, password, roles, scopes } = req.body ?? {};
      const users = this.dbUsers.get(req.params.id) ?? new Set();
      if (users.has(username)) return res.status(409).json({ error: 409, errorCode: 'USER_ALREADY_EXISTS' });
      const clusterName = scopes?.[0]?.name;
      const c = this.clusters.get(`${req.params.id}/${clusterName}`);
      if (!c || c.stateName !== 'IDLE') return res.status(400).json({ error: 400, errorCode: 'CLUSTER_NOT_READY' });
      const client = await this.rootClient(c);
      try {
        await client.db('admin').command({ createUser: username, pwd: password, roles: (roles ?? []).map((r: { databaseName: string; roleName: string }) => ({ role: r.roleName, db: r.databaseName })) });
      } finally {
        await client.close();
      }
      users.add(username);
      this.dbUsers.set(req.params.id, users);
      res.status(201).json({ username, databaseName: 'admin', groupId: req.params.id, roles, scopes });
    });

    api.patch('/groups/:id/databaseUsers/admin/:username', async (req, res) => {
      if (await this.maybeFail('updateDbUser', res)) return;
      const users = this.dbUsers.get(req.params.id);
      if (!users?.has(req.params.username)) return res.status(404).json({ error: 404, errorCode: 'USERNAME_NOT_FOUND' });
      for (const c of this.clusters.values()) {
        if (c.groupId !== req.params.id || !c.server) continue;
        const client = await this.rootClient(c);
        try {
          await client.db('admin').command({ updateUser: req.params.username, pwd: req.body?.password });
        } finally {
          await client.close();
        }
      }
      res.json({ username: req.params.username, databaseName: 'admin' });
    });

    api.delete('/groups/:id/databaseUsers/admin/:username', async (req, res) => {
      if (await this.maybeFail('deleteDbUser', res)) return;
      const users = this.dbUsers.get(req.params.id);
      if (!users?.delete(req.params.username)) return res.status(404).json({ error: 404, errorCode: 'USERNAME_NOT_FOUND' });
      res.status(204).end();
    });

    api.post('/groups/:id/accessList', async (req, res) => {
      if (await this.maybeFail('accessList', res)) return;
      const entries = Array.isArray(req.body) ? req.body : [];
      if (entries.some((e: { cidrBlock?: string }) => e.cidrBlock === '0.0.0.0/0')) return res.status(400).json({ error: 400, errorCode: 'MOCK_REFUSES_OPEN_ACCESS' });
      const list = this.accessLists.get(req.params.id) ?? [];
      for (const e of entries) if (!list.some((x) => x.cidrBlock === e.cidrBlock)) list.push({ cidrBlock: e.cidrBlock, comment: e.comment });
      this.accessLists.set(req.params.id, list);
      res.status(201).json({ results: list, totalCount: list.length });
    });

    app.use('/api/atlas/v2', api);

    await new Promise<void>((resolve) => {
      this.server = app.listen(this.opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    const { port } = this.server!.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}/api/atlas/v2`;
    return this.url;
  }

  private async removeCluster(key: string, c: MockCluster) {
    await c.server?.stop({ doCleanup: true, force: true }).catch(() => undefined);
    this.clusters.delete(key);
  }

  private clusterView(c: MockCluster) {
    const standard = c.server && c.stateName === 'IDLE' ? c.server.getUri().replace(/\/$/, '') : undefined;
    return {
      name: c.name,
      stateName: c.stateName,
      mongoDBVersion: '8.0.0',
      clusterType: 'REPLICASET',
      connectionStrings: standard ? { standard } : {},
      replicationSpecs: [{ regionConfigs: [{ providerName: 'TENANT', backingProviderName: 'AWS', regionName: 'AP_SOUTH_1', electableSpecs: { instanceSize: c.instanceSize } }] }],
    };
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    for (const c of this.clusters.values()) await c.server?.stop({ doCleanup: true, force: true }).catch(() => undefined);
  }
}
