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

## AI policy extraction → the policy form (Policies → Upload Policy)

PDFs in (one reading per PDF), the policy form (FRD 8.2) prefilled, the user checks and saves, a
real policy is created with its PDF attached. No PDF is ever stored in MongoDB.

```
GET  /api/v1/app/policy-extractions/:id   completed reading + `form`: prefill (form field names, rupees,
                                          YYYY-MM-DD), a status per field (FOUND, NOT_FOUND,
                                          NOT_APPLICABLE, MASKED, NEEDS_REVIEW), suggested customer /
                                          insurance company / plan matches (src/modules/tenant/extractions/prefill.ts)
POST /api/v1/app/policies { ..., extractionJobId }   the normal policy API: locks the reading (one
                                          save), copies its PDF to the document store, creates the
                                          policy, marks the reading saved. A failed save keeps the
                                          reading for a retry (no new credit).
GET  /api/v1/app/policy-extractions/:id/document   the uploaded PDF, shown beside the form while it
                                          is reviewed (creator only, until saved)
GET  /api/v1/app/policies/:id/documents/:documentId   the attached PDF (policies.read)
GET  /api/v1/app/policies/summary         the dashboard overview (policies.read): counts and premium
                                          by effective status and by type, policies added per month
                                          (last 6 months, India time), renewals due in 30 days, latest 6
/api/v1/app/insurers                      the company's own insurance companies and plans
```

- The AI returns printed values only (in the document's own words); normalising and calculations are
  done by the backend. End / premium end dates and the term are calculated only when not printed
  (start + N years - 1 day), always marked NEEDS_REVIEW. The printed total premium is compared with
  the printed net + GST (+ add-on, + stamp duty; Motor: OD + TP) and a difference of more than Rs 1
  is flagged, never replaced. GST printed only as CGST + SGST / IGST is added up (marked).
- Plan type: Fresh / Renewal / Port. When not printed but a previous insurer is (portability
  section): Port (another insurer) or Renewal (same insurer), marked for review.
- Masked mobile numbers and emails (XXXX / ****) are never prefilled; the user enters them.
  The full mobile must end with the digits the PDF shows. Customer email is optional (unique when
  given); older tenant databases get the matching index once on connection (schema version 2,
  src/core/db/tenantDatabase.ts upgradeTenantDatabase).
- PDF text keeps its layout: one line per printed line, " | " between table columns, so a label
  and its amount stay together. Several PDFs are read at the same time (EXTRACTION_CONCURRENCY,
  default 3 per server).
- Known wordings ("Single Premium", "IPG", "New") are simply FOUND (the printed word is shown);
  only refused, missing, calculated or conflicting values need a look. Two printed GST figures that
  disagree: the one that adds up to the printed total is used. A masked mobile is kept as printed.
- The client app saves each read PDF as a policy automatically (unless switched off): a clear
  customer match (`matches.autoCustomerId`) is used, else a new customer is created; a policy that
  has already ended is saved as Expired. Policies can be edited afterwards (PATCH, also Expired
  ones; not Cancelled), including the customer's contact details.
- Also read from the PDF: issue date, policyholder date of birth / gender, insured persons (name,
  gender, date of birth, age, relationship), add-ons opted (with their premium when printed; shown
  for reference, not added to the premium), nominee, agent / broker (name, code, phone), TPA.
  Reference by and commission % are the agency's own, entered by hand.
- Login date: only a date explicitly labelled as the login date. Customer payment mode (Cash /
  Online / Cheque / ECS) is separate from the premium payment mode.
- Customers are only suggested (same mobile / email / name), never assigned.
- Insurance company / plan: matched with the company's own list by comparable name ("ICICI Lombard"
  = "ICICI LOMBARD GENERAL INSURANCE CO LTD"; src/modules/tenant/insurers/insurer.lookup.ts). Not in
  the list: the printed name is proposed as new and added to the list when the policy is saved
  (`newInsuranceCompany` / `newCompanyPlan` on POST /policies); a similar existing name is shown
  for the user to pick instead.
- Policy PDFs: `POLICY_DOCUMENTS_DIR` on the backend server (src/modules/tenant/policies/policyDocuments.ts,
  behind a DocumentStore interface for a later move to S3). One backend server only for now.
- The full uploaded PDF is kept (never sent to the AI) until the policy is saved or the reading expires.

```
POST /api/v1/app/policy-extractions   (one PDF + Idempotency-Key; policies.create; type detected from the PDF)
  → upload streamed to a temp folder (TempFileStore / LocalDiskStore), checked for "%PDF-"
  → ONE transaction: job created + 1 AI credit taken (aicreditledger + audit log)
extraction worker (every API instance; only the instance holding the file claims the job)
  CHECKING_PDF    file exists, SHA-256 matches the upload
  LIMITING_PAGES  new PDF with pages 1..12 only (pdf-lib), re-checked by pdf-lib AND pdf.js; original deleted
  READING_TEXT    text of each page of the 12-page copy (pdf.js)
  AI_READING      the text, or for scanned pages ONLY the verified 12-page copy, to OpenAI
  VALIDATING      schema check: missing → null, wrong types → null + warning, never guessed
GET /api/v1/app/policy-extractions/:id   (creator only; 410 after 2 hours)
```

- The insurance type is detected from the PDF (not chosen by the user); the result has the policy-form
  fields (FRD 8.2) of that type. One model for everything: `OPENAI_MODEL` (default gpt-4o-mini).
- Code: `src/modules/platform/extractions/` (job and ledger models, storage, `pdf/pdfThread.ts`,
  `ai/prompts.ts` with the PHP reader's rules and the form fields, `ai/openaiClient.ts`),
  `src/jobs/extraction.worker.ts`, routes in `src/modules/tenant/extractions/`.
- PDF work runs in a worker thread with a hard timeout, so a huge PDF can't freeze the API.
- Credits: refunded for our/OpenAI failures (including a 12-page copy too large for OpenAI); not for
  invalid, corrupt, encrypted or unsupported PDFs or a cancel after processing began. At most one
  debit and one refund per job (unique ledger index).
- Restarts: a job resumes only from a file that still exists with the right SHA-256 (the original or
  the 12-page copy); otherwise FILE_UNAVAILABLE / FILE_INTEGRITY_FAILED and refunded. 2 attempts max.
  Jobs past their deadline are failed and refunded by any instance; leftover files are swept.
- Several instances without a shared disk: each upload is processed by the instance that received
  it (`EXTRACTION_NODE_ID`, default hostname). A shared store can be added behind `TempFileStore`.
- Switch: `AI_EXTRACTION_ENABLED` (off by default in production). Key: `OPENAI_API_KEY` (backend only).
- Tests use generated PDFs and a local mock OpenAI (`tests/support/mockOpenAI.ts`); in tests the env
  rules refuse any non-local OpenAI address.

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
`*.validation.ts`. Controllers and services are plain exported functions; tenant data is always
reached through `tenantModels()` (the client's own database). See `CONVENTIONS.md`.

## Tests

`npm test` runs everything (about 5–10 minutes). No real Atlas or production data is used.

| Command | What it checks |
|---|---|
| `npm run test:unit` | small pieces: Atlas client guards, provisioning steps, sessions, encryption |
| `npm run test:integration` | database rules and tenant isolation |
| `npm run test:e2e` | login, roles, invitations, two clients kept apart |
| `npm run test:workflow` | the whole system over HTTP with a mock Atlas (scenarios A–G) |
| `tests/unit/extraction.test.ts` (in `test:unit`) | AI policy extraction with generated PDFs and a mock OpenAI: 12-page limit on every path, credits, recovery, isolation |
| `tests/unit/generateModule.test.ts` (in `test:unit`) | `npm run make` on a temporary copy of the backend: layered files, tenant-scoped model registered in `tenantModels.ts`, the copy compiles |
