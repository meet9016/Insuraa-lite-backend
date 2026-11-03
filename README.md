# Insuraa Lite — Backend API (multi-tenant SaaS)

One Express + MongoDB API for both frontends:

- `Insuraa-lite-frontend` — client app (each client's owner, admins and staff), port 3003
- `Insuraa-lite-superadmin` — Super Admin panel (platform owner), port 3004

**Data:** a **platform database** holds users, clients (tenants), memberships, sessions, plans,
billing, registrations, the Atlas registry, provisioning jobs and audit logs. **Each client gets
its own Atlas project, free M0 cluster and database** (`insuraa_<clientId>`), created by a 10-step
provisioning worker. Older clients, and clients created while `PROVISIONING_MODE=off`, still use
shared collections in the platform database (`LEGACY_SHARED`), filtered by `tenantId`.
The browser never talks to a database.

For how everything fits together (lifecycle, provisioning, deletion, the main flows), read
**[HOW-IT-WORKS.md](HOW-IT-WORKS.md)**. Every environment variable is in `.env.example`.

## Quick start

```bash
npm install
cp .env.example .env        # set APP_ENV and PLATFORM_MONGODB_URI (replica set; database name ending in _dev)
npm test                    # all tests on throwaway in-memory MongoDB + a mock Atlas (never your .env database)
npm run bootstrap           # indexes, first Super Admin (SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD), default plans
npm run dev                 # http://localhost:5000/api/health
```

Optional demo data: `npm run seed` (**wipes** the database in `PLATFORM_MONGODB_URI` first). Demo
logins (password `password123`):

| Email | Lands in |
| --- | --- |
| superadmin@insuraa.com | Super Admin panel |
| owner1@insuraa.com | Client One (paid Pro plan) |
| owner2@insuraa.com | Client Two (trial) |
| staff@insuraa.com | Works for both clients → workspace picker |

To try provisioning without real Atlas: `npm run dev:mock-atlas` and `PROVISIONING_MODE=mock`
(see `.env.example`). `PROVISIONING_MODE=atlas` uses the real Atlas API and also needs
`ATLAS_LIVE_PROVISIONING_APPROVED=true`; only free M0 clusters are ever created.

## Client lifecycle (summary)

`PROVISIONING → ACTIVE_TRIAL (7 days, starts when the workspace is READY) → TRIAL_EXPIRING →
TRIAL_EXPIRED (whole company blocked, data kept 14 days) → CLEANUP_ELIGIBLE → DELETION_IN_PROGRESS → DELETED`,
plus `ACTIVE_PAID`, `SUSPENDED` and `PROVISIONING_FAILED`.

- Trial allowances: 50 policies and 50 AI credits, enforced on the backend. A policy counts when it is
  created; deleting it gives nothing back.
- Nothing is ever deleted automatically. Only a Super Admin can delete a `CLEANUP_ELIGIBLE` client that
  never paid, by typing its name, and only while a background worker runs. The client record stays
  as a `DELETED` tombstone.
- Self-registration needs a verified email and an SMS code. One trial per email, mobile and GST number.

## Folder structure

```
src/
  app.ts, server.ts      Express app; server starts the lifecycle job and the provisioning worker (RUN_JOBS=true)
  config/                env (validated at startup: env.schema.ts), database
  core/                  shared plumbing, no business rules
    http/                ApiError, ApiResponse, asyncHandler
    auth/jwt.ts          token kinds: platform | tenant | select
    context/             AsyncLocalStorage request context (tenantId, models)
    db/                  tenant connections, tenant models, tenantScope plugin, withTransaction
    middlewares/         authenticate, tenantContext (membership + lifecycle check), validate, error, rateLimiter, csrf
    validation/          shared Zod helpers
  modules/
    auth/                login, verified registration, select/switch tenant, refresh, invitations, password reset
    platform/            platform database (not tenant-scoped)
      users/ tenants/ memberships/ sessions/ invitations/ plans/ billing/
      tenants/           lifecycle (tenantLifecycle*.ts), allowances, deletion, Super Admin client endpoints
      registrations/     self-service registration + per-phone/email message limits
      integrations/      SMS, GST and pincode providers (dev outbox / disabled until real ones exist)
      atlas/             Atlas API client, registry, 10-step provisioning, cleanup
      credentials/       encrypted database passwords and Atlas secrets
      email/ audit/      email templates + outbox, audit log
      workers/           worker heartbeat (is a background worker running?)
      extractions/       AI policy extraction: jobs, credit ledger, temp file store, PDF thread, OpenAI client, prompts
    tenant/insurers/     the company's own insurance companies and plans
    tenant/extractions/  upload routes and the policy-form prefill (prefill.ts)
    tenant/policies/     policies, incl. FRD 8.2 fields and attached PDFs (policyDocuments.ts)
    tenant/              each client's own data: customers, policies, claims, staff, team, billing view
    super-admin/         /v1/platform router, dashboard and system info
  jobs/                  lifecycle.job.ts (trials, retention, paid plans; every 5 min), provisioning.worker.ts
  routes/index.ts        mounts /v1/auth, /v1/app/*, /v1/platform/*
  scripts/               bootstrap, seed, migrations, audits (see Scripts)
tests/
  unit/                  services with in-memory MongoDB and a mock Atlas
  integration/           tenant isolation, background jobs
  e2e/                   multiTenant.e2e.mjs and workflow.e2e.mts: the real server over HTTP
  support/               mock Atlas server
```

Each feature folder follows the same split: `*.routes.ts` (URLs + middleware only),
`*.controller.ts` (HTTP in/out), `*.service.ts` (business rules + database),
`*.model.ts` (schema + indexes), `*.validation.ts` (Zod schemas).
Controllers and services export named functions and are imported as namespaces
(`import * as ClaimService from './claim.service.js'`); classes are kept only for errors and for
objects with real state or a lifecycle. Details, tenant vs platform models and the list of classes:
[CONVENTIONS.md](CONVENTIONS.md).

## API layout

| Prefix | Who | Guard |
| --- | --- | --- |
| `/api/v1/auth/*` | Everyone | public, or tenant token |
| `/api/v1/app/*` | Client owner, admins, staff | tenant token + `tenantContext()` (membership, lifecycle access, `X-Tenant-Id` tab check) |
| `/api/v1/platform/*` | Super Admin | platform token |
| `/api/dev/outbox`, `/api/dev/sms` | Development only | not mounted in production |

## Rules for new code

1. Tenant data model? Add it to `core/db/tenantModels.ts` (it then lives in each client's own database,
   and in the shared collections for `LEGACY_SHARED` clients) and put `tenantId` first in every index.
2. Never read `tenantId` from the request body, query or headers. It comes from the token via `tenantContext()`.
3. Platform models (users, tenants, memberships, plans, billing) are not auto-filtered: pass `tenantId` explicitly.
4. Limits: `TenantService.consumeQuota(tenantId, 'customers')` / `releaseQuota` for plan limits;
   `EntitlementService.consume(tenantId, 'policies' | 'aiCredits')` for trial allowances.
5. Lifecycle state changes only through `TenantLifecycleService.transition()`.
6. Money in paise (integers). Dates in UTC.

## Error codes the frontends handle

| HTTP | code | Meaning |
| --- | --- | --- |
| 401 | `TOKEN_EXPIRED` | call `/auth/refresh` and retry |
| 401 | `SESSION_REVOKED` / `REFRESH_REUSED` | sign in again |
| 402 | `TRIAL_EXPIRED` | the whole company is blocked (trial over) |
| 403 | `ACCOUNT_SUSPENDED` / `ACCOUNT_CLOSED` | company suspended / deleted |
| 503 | `WORKSPACE_PREPARING` / `WORKSPACE_PROVISIONING_FAILED` | own database not ready yet / failed |
| 403 | `NOT_A_MEMBER` | user removed from this company |
| 403 | `POLICY_QUOTA_EXCEEDED` / `AI_CREDITS_EXHAUSTED` / `ENTITLEMENTS_NOT_SET` | allowance used up / not set up yet |
| 503 | `AI_EXTRACTION_DISABLED` / `AI_EXTRACTION_NOT_CONFIGURED` | AI policy reading switched off / no OpenAI key |
| 410 | `RESULT_EXPIRED` | an extraction result older than 2 hours |
| 403 | `PLAN_LIMIT_REACHED` / `ROLE_REQUIRED` / `PERMISSION_REQUIRED` | limit or permission |
| 409 / 428 | `TENANT_MISMATCH` / `TENANT_HEADER_REQUIRED` | the tab shows another company: reload |
| 429 | `RATE_LIMITED` / `VERIFICATION_LIMIT` | too many requests / verification messages |

## Scripts

Options go after `--`, e.g. `npm run tenants:migrate -- --tenant=<id> --dry-run`; this also works in
Windows PowerShell (`src/scripts/cliArgs.ts`). The one exception is `--apply`, which npm swallows in
PowerShell: write the separator quoted there, `npm run tenants:migrate-lifecycle '--' --apply`.

| Command | What it does |
| --- | --- |
| `npm run dev` | Start with reload |
| `npm run build && npm start` | Production build |
| `npm run bootstrap` | Indexes, first Super Admin, default plans. Never deletes anything |
| `npm run seed` | **Wipes** the database, then loads demo data |
| `npm run db:reset -- --confirm=<db name>` | **Drops the whole database.** Refused in production |
| `npm run dev:mock-atlas` | Local mock Atlas for `PROVISIONING_MODE=mock` |
| `npm run tenants:migrate-lifecycle` | Stores lifecycle and allowances for older clients. Dry run by default; `-- --apply` writes (production also needs `--confirm-production`) |
| `npm run tenants:migrate` | Copies a shared-database client's data into its own database after provisioning |
| `npm run tenants:audit-shared` | Read-only: is any client or row still on the shared collections? |
| `npm run credentials:rotate` | Re-encrypts stored credentials with a new key |
| `npm run make <name>` | Generate a tenant module (model, validation, service, controller, routes), register its schema in `core/db/tenantModels.ts` and mount it at `/api/v1/app/<name>s` |
| `npm test` | All suites below (5–10 minutes) |
| `npm run test:unit` | Services, provisioning, lifecycle, registration, deletion, refresh, Atlas client guards |
| `npm run test:integration` | Tenant isolation, background jobs |
| `npm run test:e2e` | Login, roles, invitations, registration, two clients kept apart (HTTP) |
| `npm run test:workflow` | The whole system over HTTP with a mock Atlas (scenarios A–G) |

## Configuration files

| File | Purpose |
| --- | --- |
| `package.json` | Dependencies and the scripts above |
| `package-lock.json` | Exact dependency versions (managed by npm) |
| `tsconfig.json` | TypeScript compiler settings; compiles `src/` to `dist/` |
| `.env.example` | Every environment variable with safe placeholders (copy to `.env`; never commit `.env`) |
| `HOW-IT-WORKS.md` | How the system works, for developers |
| `Insuraa-Lite.postman_collection.json` | Old Postman collection. **Out of date**: it lists the pre-multi-tenant endpoints |
