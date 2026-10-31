# Insuraa Lite — Backend API (multi-tenant SaaS)

One Express + MongoDB API for both frontends:

- `Insuraa-lite-frontend` — website + client panel (client admins and their staff)
- `Insuraa-lite-superadmin` — super admin panel (platform owner)

All clients (tenants) share one database. Every tenant-owned record has a `tenantId`,
and the backend filters by it automatically.

## Quick start

```bash
npm install
cp .env.example .env        # set APP_ENV and PLATFORM_MONGODB_URI (replica set; database name ending in _dev)
npm test                    # integration + end-to-end tests on a throwaway in-memory MongoDB
npm run seed                # WARNING: wipes the database in PLATFORM_MONGODB_URI, then loads demo data
npm run dev                 # http://localhost:5000/api/health
```

Demo logins (password `password123`):

| Email | Lands in |
| --- | --- |
| superadmin@insuraa.com | Super admin panel (`/v1/platform/auth/login`) |
| owner1@insuraa.com | Client One (paid Pro plan) |
| owner2@insuraa.com | Client Two (7-day trial) |
| staff@insuraa.com | Works for both clients → workspace picker |

## Folder structure

```
src/
  app.ts, server.ts
  config/              env (validated at startup), database
  core/                shared plumbing, no business rules
    http/              ApiError, ApiResponse, asyncHandler
    auth/jwt.ts        token kinds: platform | tenant | select
    context/           AsyncLocalStorage request context (tenantId)
    db/                tenantScope.plugin.ts, withTransaction
    middlewares/       authenticate, tenantContext, requireRole, validate, error, rateLimiter
    validation/        shared Zod helpers (objectId, pagination)
  modules/
    platform/          NOT tenant-scoped
      users/           one per human; super admin user endpoints
      tenants/         one per client; TenantService + super admin client endpoints
      memberships/     user ↔ tenant + role (managed through tenant/team)
      plans/           plan catalogue + super admin plan endpoints
      billing/         subscriptions, payments, BillingService.activatePlan
    auth/              login, registration (verified), select/switch tenant, refresh, me
    tenant/            tenant-scoped data (plugin applied)
      customers/
      team/
      billing/         read-only billing view for the client
    super-admin/       /platform router, dashboard and system info
  jobs/                hourly: trial expiry, past_due, expired
  routes/index.ts      mounts /v1/auth, /v1/app/*, /v1/platform/*
  scripts/             seed, generateModule (npm run make)
tests/
  integration/         model-level tenant isolation, payment idempotency, background job
  e2e/                 full HTTP flows against a real server
docs/
  mongodb-atlas-setup.md
```

Each feature folder follows the same split: `*.routes.ts` (URLs + middleware only),
`*.controller.ts` (HTTP in/out), `*.service.ts` (business rules + database),
`*.model.ts` (schema + indexes), `*.validation.ts` (Zod schemas).

## API layout

| Prefix | Who | Guard |
| --- | --- | --- |
| `/api/v1/auth/*` | Everyone | public or tenant token |
| `/api/v1/app/*` | Client admin + staff | tenant token + `tenantContext()` |
| `/api/v1/platform/*` | Super admin | platform token |

## Rules for new code

1. Tenant data model? Add `schema.plugin(tenantScopePlugin)` and put `tenantId` first in every index.
   `npm run make policy` generates a ready module in `modules/tenant/policy/` and mounts it at `/api/v1/app/policys`.
2. Never read `tenantId` from the request body, query or headers. It comes from the token via `tenantContext()`.
3. Platform models (users, tenants, memberships, plans, billing) are not auto-filtered: pass `tenantId` explicitly.
4. Plan limits: `TenantService.consumeQuota(tenantId, 'customers')` before creating, `releaseQuota` after deleting.
5. Money in paise (integers). Dates in UTC.

## Error codes the frontend should handle

| HTTP | code | Meaning |
| --- | --- | --- |
| 401 | `TOKEN_EXPIRED` | call `/auth/refresh` and retry |
| 401 | `SESSION_REVOKED` | log out |
| 402 | `SUBSCRIPTION_REQUIRED` | trial/plan ended → go to billing |
| 403 | `TENANT_SUSPENDED` | client suspended by super admin |
| 403 | `NOT_A_MEMBER` | user removed from this tenant |
| 403 | `PLAN_LIMIT_REACHED` | upgrade needed |
| 403 | `ROLE_REQUIRED` | role too low |

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start with reload |
| `npm run build && npm start` | Production build |
| `npm run bootstrap` | Create indexes, the first super admin (`SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD`) and default plans. Never deletes anything |
| `npm run db:reset -- --confirm=<db name>` | **Drops the whole database.** Refused in production. Run `bootstrap` afterwards |
| `npm run seed` | Reset DB with demo tenants |
| `npm run make <name>` | Generate a tenant-scoped module |
| `npm test` | Integration + end-to-end tests (own in-memory DB, never your .env database) |
| `npm run test:integration` | Model-level isolation, payment idempotency, background job |
| `npm run test:e2e` | 45 HTTP checks against a real server |

## Configuration files

| File | Purpose |
| --- | --- |
| `package.json` | Dependencies and the scripts above |
| `package-lock.json` | Exact dependency versions (managed by npm) |
| `tsconfig.json` | TypeScript compiler settings; compiles `src/` to `dist/` |
| `.env.example` | Every environment variable with safe placeholders |
| `Insuraa-Lite.postman_collection.json` | Old Postman collection. **Out of date**: it lists the pre-multi-tenant endpoints and was generated from the removed Swagger spec |
