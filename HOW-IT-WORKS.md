# How Insuraa works

A short map of the system for developers. For setup and environment variables see `README.md`
and `.env.example`.

## The three apps

| App | Folder | Port | Who uses it |
|---|---|---|---|
| Backend API | `Insuraa-lite-backend` | 5000 | both frontends |
| Client app | `Insuraa-lite-frontend` | 3003 | each client's owner, admins and staff |
| Super Admin | `Insuraa-lite-superadmin` | 3004 | you (the platform owner) |

The browser never talks to a database. Only the backend does.

## The databases

- **Platform database** (`insuraa_platform_dev` in development): users, clients (tenants),
  memberships, invitations, sessions, plans, billing, the Atlas registry, provisioning jobs,
  audit logs, emails.
- **One database per client**, on that client's own free M0 cluster in its own Atlas project:
  customers, policies, claims, staff profiles. Named `insuraa_<clientId>`.
- Older clients (and any client created while `PROVISIONING_MODE=off`) use the platform database
  instead (`LEGACY_SHARED`) until a Super Admin provisions them and their data is migrated.
  `npm run tenants:audit-shared` (read-only) tells whether any client still does.

## The client lifecycle (one state per client)

`tenant.lifecycle.state` is the single source of truth for whether a company may use Insuraa
(`src/modules/platform/tenants/tenantLifecycle.ts`). Only `TenantLifecycleService` changes it, and
only along allowed moves; every change is in `lifecycle.history` and the audit log.

```
PROVISIONING ─► ACTIVE_TRIAL ─► TRIAL_EXPIRING ─► TRIAL_EXPIRED ─► CLEANUP_ELIGIBLE ─► DELETION_IN_PROGRESS ─► DELETED
     │            (7 days)        (2 days left)    (blocked; data      (14 days later;     (only after a Super
     ▼                                              kept 14 days)        never automatic)     Admin types the name)
PROVISIONING_FAILED            ACTIVE_PAID (plan activated: same client, project and data)
                               SUSPENDED (by a Super Admin, or a paid plan past its grace period)
```

- **Access**: only `ACTIVE_TRIAL`, `TRIAL_EXPIRING` and `ACTIVE_PAID`. Checked for EVERY company user on
  every request, at login, workspace selection and token refresh, so old tokens stop working at the
  exact trial end. Errors: `402 TRIAL_EXPIRED`, `403 ACCOUNT_SUSPENDED`, `403 ACCOUNT_CLOSED`.
- **Lifecycle job** (`src/jobs/lifecycle.job.ts`, every 5 minutes): trial ends soon → `TRIAL_EXPIRING`
  (email); trial over → `TRIAL_EXPIRED` (sessions ended, company + Super Admins emailed, retention
  `TRIAL_RETENTION_DAYS`=14 starts); retention over → `CLEANUP_ELIGIBLE` (Super Admins emailed).
- **Allowances** (`entitlements.service.ts`): trial = 50 policies + 50 AI credits. A policy counts when
  created; deleting it gives nothing back; the 51st is refused (`POLICY_QUOTA_EXCEEDED`).
- **Deletion** (`tenantDeletion.service.ts`): Super Admin only, `CLEANUP_ELIGIBLE` only (and the 14 days
  re-checked from the trial end date), never for a client that paid, name typed to confirm, and only
  while a background worker runs (worker heartbeat, `workers/workerHealth.ts`; otherwise
  `DELETION_WORKER_UNAVAILABLE` and nothing changes). Removes the client's Atlas project, cluster,
  database user, records, shared rows, memberships and the accounts of people with no other company.
  Progress, every step (audit trail) and retries are shown in Super Admin. The client record stays as
  a small `DELETED` tombstone. A client being deleted or deleted can never be provisioned again.
- **Refresh with several companies**: the company is checked before the refresh token is rotated, so a
  blocked company never signs the person out of their other companies.
- **Allowances of older clients**: a trial client with no stored allowances can't create policies
  (`ENTITLEMENTS_NOT_SET`) until `npm run tenants:migrate-lifecycle -- --apply` stores them; paid ones work.

## The 10 flows

1. **A company registers itself** (client app → Start free trial) — details (incl. address, optional
   GST, pincode lookup) → email link + SMS code → company and Admin created → the SAME provisioning →
   trial starts when ready. Code: `src/modules/platform/registrations/registration.service.ts`,
   `src/modules/auth/auth.service.ts` (`completeRegistration`). One trial per email, mobile and GST.
   Registration never says whether an email has an account (the address gets the link or a notice)
   and never checks a password. Limits per IP and per mobile number / email address. If provisioning
   can't be requested right after, the lifecycle job requests it again.
   **Or a Super Admin creates a client** — Super Admin → Clients → Add client (company + owner email):
   creates the client, emails the owner an invitation and starts provisioning.
   Code: `src/modules/platform/tenants/tenantOnboarding.service.ts`.
2. **Provisioning** — the worker creates the client's Atlas project, M0 cluster, database user,
   network access and database, checks it and marks the client READY. See the next section.
3. **Owner accepts the invitation** — opens the link, chooses a password, lands in the dashboard.
   Code: `src/modules/platform/invitations/`, `src/modules/auth/auth.service.ts` (`acceptInvitation`).
4. **Login** — one client: straight in; several: pick one. Each browser tab stays on its client
   (sent as `X-Tenant-Id`, always checked against the membership on the server).
   Code: `src/modules/auth/`.
5. **Sessions** — 15-minute access token + refresh token in an httpOnly cookie, rotated on every
   use; devices list; log out everywhere. Code: `src/modules/platform/sessions/`, `src/core/auth/`.
6. **Team** — owner/admin invites staff; roles and permissions decide what they can do.
   Code: `src/modules/tenant/team/`, `src/modules/platform/memberships/permissions.ts`.
7. **Daily work** — customers → policies → claims, stored in the client's own database.
   Code: `src/modules/tenant/customers|policies|claims|staff/`.
8. **Password reset** — emailed one-time link (1 hour). Code: `src/modules/platform/users/passwordReset.service.ts`.
9. **When provisioning fails** — automatic retries, then "needs review": Retry or Clean up in
   Super Admin. Code: `src/modules/platform/atlas/provisioning/runJob.ts`, `cleanup.ts`.
10. **Trial end, retention and deletion** — see "The client lifecycle" above. Old shared-database
    clients: provision + `npm run tenants:migrate`. Code: `src/modules/platform/tenants/tenantMigration.service.ts`.

## Provisioning (where clients get their project and cluster)

Everything is in `src/modules/platform/atlas/`:

```
provisioning.service.ts          entry point: requestProvisioning, retry, markForReview, cleanup
provisioning/
  steps/1-reserveCapacity.ts     take a project slot in ATLAS_ORG_ID (never another organization)
  steps/2-createProject.ts       Atlas project insuraa-<env>-<id>; ID saved first, then ownership checked
  steps/3-createCluster.ts       one free M0 cluster (paid tiers are refused)
  steps/4-waitClusterReady.ts    until Atlas says IDLE (3–10 minutes)
  steps/5-createDbUser.ts        user t_<id>, can only use insuraa_<id>; password encrypted first
  steps/6-configureNetwork.ts    only the backend's IP (/32) may connect
  steps/7-initializeDatabase.ts  identity marker, collections, indexes
  steps/8-verifyConnection.ts    identity check + isolation check
  steps/9-saveMapping.ts         link everything on the client record
  steps/10-activate.ts           READY, trial starts
  runJob.ts                      runs the steps in order; retries / waits / needs review
  cleanup.ts                     background removal of a failed job's resources
  helpers.ts                     names, organization check, ownership check, DB connection
  errors.ts                      which failures are retried and which need review
atlasClient.ts                   the only code that calls the Atlas API (with safety guards)
atlasClientFactory.ts            uses ONLY the organization in ATLAS_ORG_ID; syncs its secret from .env
```

The worker that runs jobs: `src/jobs/provisioning.worker.ts` (polls every few seconds; two
workers can never run the same job). Connecting a request to the right client database:
`src/core/middlewares/tenantContext.middleware.ts` and `src/core/db/tenantConnections.ts`.

### Safety rules built into the code

- Only **M0** clusters; no upgrades, no Flex/Serverless; no paid fallback when capacity is missing.
- Network access only as single IPs (`a.b.c.d/32`); `0.0.0.0/0` is refused.
- Only the organization in `ATLAS_ORG_ID`; a protected organization is refused.
- Only an active Super Admin, or a company's own COMPLETED (email- and SMS-verified) registration, can start provisioning.
- A project is deleted only after Atlas confirms it is this client's.
- A client is marked READY only by the last step, after the identity and isolation checks.
- No secrets in logs, API responses or the Super Admin UI.

### Turning it on and off

| `PROVISIONING_MODE` | What happens |
|---|---|
| `off` | No Atlas calls; new clients use the shared database |
| `mock` | A fake Atlas on your PC (`npm run dev:mock-atlas`) — for testing |
| `atlas` | Real Atlas; also needs `ATLAS_LIVE_PROVISIONING_APPROVED=true` |

### Reading a failure

Super Admin → the client page shows the error code and, for Atlas failures, Atlas's own reason
(for example `Atlas 403 ORG_REQUIRES_ACCESS_LIST on GET /orgs/:id/groups`). The backend console
shows the same line starting with ⚠️. Common ones:

| Code | Meaning / fix |
|---|---|
| `ORG_REQUIRES_ACCESS_LIST` | Add the backend's IP to the service account's API Access List in Atlas |
| `ATLAS_UNAUTHORIZED` | Wrong service-account ID/secret in `.env` (restart after changing it) |
| `ORGANIZATION_*` | `ATLAS_ORG_ID` missing, disabled, protected or not matching |
| `NO_CAPACITY` | Organization project limit reached; the job waits |
| `TENANT_DB_UNREACHABLE` | Usually Atlas still applying the IP rule; retried automatically |

## Folder map (backend `src/`)

```
config/        environment checks (env.schema.ts), database connection
core/          shared building blocks: auth tokens, middlewares, tenant DB connections, encryption
modules/
  auth/        login, registration, invitations accept, refresh, password reset (HTTP layer)
  platform/    everything in the platform database: users, tenants, memberships, invitations,
               sessions, email, billing, plans, audit, credentials, atlas (provisioning)
  tenant/      everything in a client's own database: customers, policies, claims, staff, team
  super-admin/ Super Admin routes and dashboard
jobs/          background workers (provisioning, trial/subscription status)
scripts/       bootstrap, seed (destructive), migrate tenant data, rotate credentials
```

Each feature folder follows the same pattern: `*.routes.ts` (URLs) → `*.controller.ts`
(request/response) → `*.service.ts` (the logic) → `*.model.ts` (database), with input checks in
`*.validation.ts`.

## Tests

`npm test` runs everything (about 5–10 minutes). No real Atlas or production data is used.

| Command | What it checks |
|---|---|
| `npm run test:unit` | small pieces: Atlas client guards, provisioning steps, sessions, encryption |
| `npm run test:integration` | database rules and tenant isolation |
| `npm run test:e2e` | login, roles, invitations, two clients kept apart |
| `npm run test:workflow` | the whole system over HTTP with a mock Atlas (scenarios A–G) |
