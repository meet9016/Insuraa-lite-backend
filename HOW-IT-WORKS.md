# How Insuraa works

A short map of the system for developers. For setup and environment variables see `README.md`
and `.env.example`.

## The three apps

| App | Folder | Port | Who uses it |
|---|---|---|---|
| Backend API | `Insuraa-lite-backend` | 5000 | both frontends |
| Client app | `Insuraa-lite-frontend` | 3003 | each client's owner, admins and staff |
| Super Admin | `Insuraa-lite-superadmin` | 3004 | you (the platform owner) and your sales executives (CRM only) |

The browser never talks to a database. Only the backend does.

## The databases

- **Platform database** (`insuraa_platform_dev` in development): users, clients (tenants),
  memberships, invitations, sessions, plans, billing, the Atlas registry, provisioning jobs,
  audit logs, emails, and the sales CRM (staff are users with a `platformRole`; client notes and
  follow-ups in `clientnotes`; assignment and activity summaries on each tenant).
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
- **Allowances** (`entitlements.service.ts`): trial = 50 policies + 50 policy credits. A policy counts
  when created; deleting it gives nothing back; the 51st is refused (`POLICY_QUOTA_EXCEEDED`). Paid
  plans: see "Policy credits" below (plans no longer limit customers).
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
  → ONE transaction: job created + 1 policy credit taken (company pool, or the uploading agent's
    allocation; aicreditledger + audit log; see "Policy credits")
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

## Zero-touch save: customer, family tree, agent (after a PDF is read)

`POST /api/v1/app/policy-extractions/:id/save` (`src/modules/tenant/extractions/autoSetup.service.ts`)
turns a completed reading into a policy with its people, in ONE request. The upload page calls it for
every PDF when "Save automatically" is on; "Review & save" (the form) still lets the user choose.

```
1. Customer   same PAN (one person, one PAN) > the one clear match (same full mobile / email, or same
              name + masked mobile ending the same) > NEW customer from the PDF: name (title dropped),
              mobile as printed, email, PAN, address + pincode, date of birth, gender.
              A matched customer only gets what is MISSING (never overwritten); a full printed mobile
              completes a masked one that ends the same. Agents only use customers they can see.
2. Policy     PolicyService.create (same rules, quota, PDF attached, one policy per reading).
              Fails -> a customer created in step 1 is deleted again (no orphans).
3. Family     the customer's household, else ONE High-confidence suggestion, else NEW "<Surname> Family"
              with the policyholder as Self + insured persons + a nominee who is family (relationship
              as printed; linked to an existing customer when exactly one has that name). Nobody is
              added twice; the policy is linked. Needs familyGroups.manage.
4. Agent      an agent's upload is theirs; otherwise the agent the printed code / mobile clearly
              matches (agent.match.ts), for users with policies.assign.
```

- Steps 3–4 never undo the saved policy; a problem there comes back in `setup.warnings`.
- Saves run one at a time per company (in-process queue), so several PDFs of one household uploaded
  together create ONE customer and ONE family. A retry of a saved reading returns the same policy.
- Missing policyholder name or mobile: `422 NEEDS_REVIEW` (the row waits for "Review & save").
- PAN: read by the AI (`customer_pan`; a masked PAN is shown, never used), stored on the customer
  (`customer.pan`, indexed, unique per company by the service: `DUPLICATE_PAN`).

## Reports hub (client app → Reports)

`/api/v1/app/reports` (`src/modules/tenant/reports/reports.service.ts`): six registers built live
from the company's records, each viewable (KPIs, charts, searchable paged table) and downloadable as CSV
(`/:key/export`, at most 10,000 rows): Master Policy Register, Expected Commission (recorded, or estimated
from the policy's commission %; monthly forecast; overdue = unpaid 45+ days after start; 90-day renewal
forecast), Client Portfolio (ranked by annual premium, cross-sell gaps, multi-policy families), Renewals
(-30 to +90 days, with the follow-ups recorded), Team Performance (agents' policies, credits, commission;
staff logins) and the AI Credit Ledger (every charge, refund and plan grant, running usage).
Each report has its own permission; agents get only their own business, never the team or ledger.
Not recorded, so not reported: AI token counts and renewal reminder deliveries.

## Policy credits (plans, agents' allocations)

One credit = one policy PDF uploaded and read by the AI. A plan sells credits per billing period
(`plan.limits.policyCredits`, e.g. Silver 1,000 / Gold 5,000 / Platinum 10,000 a year; null = unlimited,
which is what older plans without the field mean). Every change goes through ONE service:
`src/modules/platform/extractions/policyCredits.service.ts`.

```
tenant.entitlements.aiCredits   assigned (plan credits x periods paid), used (everyone),
                                allocated (sum of agents' allocations), agentUsed (agents' part of used)
membership.policyCredits        allocated / used, per agent login (role 'agent')
rule: (used - agentUsed) + allocated <= assigned      — allocations are part of the plan, never extra
```

- **Company user uploads**: `used + 1 + (allocated - agentUsed) <= assigned`, so credits reserved for
  agents can't be used by anyone else (`CREDITS_ALLOCATED_TO_AGENTS`; none left: `AI_CREDITS_EXHAUSTED`).
- **Agent uploads**: their membership `used + 1 <= allocated` (`AGENT_CREDITS_EXHAUSTED`), then the
  pool's `used` and `agentUsed` + 1. Agents start with 0, upload only from a PDF (a policy they save
  from it is assigned to them; never by hand: `AGENT_UPLOAD_ONLY`), and can't see or change allocations.
- **Allocating** (`PUT /v1/app/policy-credits/agents/:membershipId`, agents.manage): never more than is
  free (`INSUFFICIENT_CREDITS`), never below what the agent used (`ALLOCATION_BELOW_USED`); lowering it
  frees the rest for the company. `GET /v1/app/policy-credits` (agents.read) lists the pool and every
  agent; `GET /v1/app/policy-credits/me` is what the signed-in member can use (agents: their own).
- Every check is part of the update itself (conditional updates inside a transaction), so parallel
  uploads or allocations can't overshoot. A failed reading is refunded to whoever paid (the job's
  `credit.membershipId`); a retried upload with the same Idempotency-Key is never charged twice.
- **New plan period** (`BillingService.activatePlan`): used counters back to 0; agents keep their
  allocations if they fit the new total, otherwise they are cleared.
- Default plans: `npm run bootstrap` adds Silver / Gold / Platinum (yearly) when missing. Their prices
  are placeholders: set real ones in Super Admin → Plans before selling, and deactivate older plans.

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

## Sales team and CRM (Super Admin panel)

Insuraa's own sales executives work in the Super Admin panel next to you. Everything is platform
data; no client database is read.

| Who | Signs in | Reaches |
|---|---|---|
| Super admin (`user.isSuperAdmin`) | `/v1/platform/auth/login` | everything under `/v1/platform` |
| Staff (`user.platformRole = 'sales_executive'`) | the same login | only `/v1/platform/auth/*` and `/v1/platform/crm/*`, and there only the clients assigned to them |

- **Guards** (`core/middlewares/authenticate.middleware.ts`): `requirePlatform` = platform token +
  `requireSuperAdmin` (staff get `403 SUPER_ADMIN_REQUIRED`) on every Super Admin route;
  `requirePlatformTeam` (super admin or staff) only on the CRM router, mounted before it in
  `routes/index.ts`. Inside the CRM, `crm.service.ts` limits staff to `tenant.crm.assignedStaffId
  = them`; any other client answers 404. Staff never belong to a client company (they can't be
  invited, register, own a client or sign in to the client app: `USE_ADMIN_PANEL`).
- **Staff accounts** (`modules/platform/staff/`, super admin only, `/v1/platform/staff`): add
  (temporary password, changed at first sign-in: `mustChangePassword`), edit, deactivate /
  reactivate (signed out at once), new temporary password, assign / reassign / unassign clients
  (`POST /staff/assignments`; pending follow-ups move to the new person). All audited.
- **Notes and follow-ups** (`modules/platform/crm/`, `clientnotes`): a note = client, text, type
  (Call, WhatsApp, Email, Meeting, Other), when, author (id + name kept), optional follow-up (due
  time, reason, status Pending / Completed / Cancelled, who closed it). Notes are never edited or
  deleted; a follow-up is completed (optionally with an outcome note that can schedule the next
  one), rescheduled or cancelled. `tenant.crm.lastInteractionAt` / `nextFollowUpAt` are kept in step
  so the client list can filter and sort without reading notes.
- **Client activity** (`tenants/tenantActivity.service.ts`): `tenant.activity.lastLoginAt` (a
  sign-in into the company: login, workspace picker, switch, registration, invitation; not a token
  refresh) and `lastActiveAt` (any `/v1/app` request of a company with access, except the AI
  extraction status poll), plus the same two per membership (each user in that company). Written
  at most once per 5 minutes per user (in-process cache + conditional update, so several servers
  stay bounded), never awaited by the request, UTC. Older clients: `npm run crm:backfill-activity
  -- --apply` fills last login from `user.lastLoginAt`, only for people in exactly one company.
- **Lists and dashboards**: the client-list filters and sorts (`crm/clientQuery.ts`) are shared by
  the Super Admin Clients list (`GET /v1/platform/tenants`) and the staff list (`GET /crm/clients`):
  assigned staff / unassigned, account active / inactive, trial / paid / expired, active in 7 days,
  never logged in, inactive 7 / 15 / 30 days, follow-up due today / overdue, search incl. owner
  email; sorts newest, oldest, most / least recently active, upcoming follow-up. "Today" is the
  India business day (`Asia/Kolkata`); the panel shows times in the viewer's time zone.
  `GET /crm/dashboard` (staff: own clients) and `GET /v1/platform/sales-overview` (super admin:
  engagement, follow-ups, per-staff performance over 7 / 30 / 90 days) count recorded data only.

## Insuraa Customer app: customer accounts (Phase 1)

The mobile app for an agency's CUSTOMERS (Flutter, separate repository). Its API is `/api/v1/customer`;
staff never use it and customers never reach `/v1/app`, `/v1/auth`, `/v1/platform` or `/v1/portal`.

```
platform DB   customeraccounts       the person: verified email, password (bcrypt 12), sessionVersion, lockout
              customerlinks          account <-> (agency, that agency's Customer record); one active per pair
              customerinvitations    staff invitation: hashed link token + code + email OTP, 72 h
              customerpasswordresets OTP -> one-time reset token
              sessions (scope 'customer')  the same rotating refresh tokens as staff
agency DB     customers              unchanged: the account links to it, never copies or overwrites it
```

- **Activation (invitation only)**: staff with `customers.appInvite` (agents: only customers they can see)
  invite a customer whose record has a full email (`POST /v1/app/customers/:id/app-invitations`, language
  en/gu/hi). The email has a link (`CUSTOMER_APP_LINK_BASE/app-invite/<token>`) and a code. The app
  previews it, asks for a 6-digit email OTP (60 s cooldown, 5 codes, 5 attempts) and creates the account +
  link in ONE platform transaction. If that email already has an account, the person signs in and links
  the agency to it (`/auth/invitations/link`): never a second account, never matching by phone or email alone.
- **Tokens**: 15-minute customer access tokens (`scope: 'customer'`; account-level, or bound to one link
  with `lid`/`tid`/`cid`) + an opaque refresh token in the JSON body (no cookies). For the customer scope only,
  replaying the previous refresh token inside the 30-second grace window rotates again (a mobile response
  can be lost); after the window it is treated as theft and the session ends.
- **Every agency request** (`customerContext`, `core/middlewares/customerAuth.middleware.ts`) re-checks the
  session, the link, that agency's lifecycle (available / preparing / expired / suspended / closed) and that the
  Customer record still exists. One suspended agency answers `AGENCY_UNAVAILABLE` for its own link only.
- **Fail closed**: `policyAccess` / `customerAccess` helpers throw inside a customer request (they mean "not
  limited" for staff). Customer modules (`src/modules/customer`) only read their own records (`ownerFilter`).
- **Staff side**: app access status, revoke invitation, revoke access (`/v1/app/customers/:id/app-access...`).
  Deleting a customer revokes its link; merging two customers that BOTH use the app is refused
  (`BOTH_HAVE_APP_ACCESS`), otherwise the link moves to the kept record. Tenant deletion revokes all links.
- **Read-only agency data (Phase 3)**, `src/modules/customer/customerData.service.ts`: `GET /dashboard`, `/agency`,
  `/policies` (`?status=&type=&page=&limit=`, effective status), `/policies/:id`,
  `/policies/:id/documents/:documentId/content` (the policy PDF, `no-store`, `nosniff`, sandboxed), `/renewals`
  (-30..+90 days, buckets), `/claims` (`?open=`), `/claims/:id` (status timeline only; no decision note or staff
  names), `/family`, `/family/members/:memberId`. Responses are built from allow-lists (`customerShapes.ts`);
  staff-only fields (commission, reference by, notes, history, intermediary, created/updated by, internal ids)
  are never returned. Family: other members' names and relationships only; a member's coverage lists only the
  customer's OWN policies on which that person is insured. Agents shown: name, work phone, contact email.
- **Sandbox for app development**: `npm run dev:customer-sandbox` (in-memory DB, seeded, port 5000, APP_ENV=test;
  emails captured at `GET /api/dev/outbox?to=<email>`). Tests: `tests/integration/customerIdentity.test.ts`.
- **Not yet available in production**: an SMS provider. Email is sent over SMTP (see "Email" below).

## Email (SMTP, queue, templates)

Code: `src/modules/platform/email/`, worker `src/jobs/email.worker.ts`. Business code only calls
`EmailService.send({ template, to, data, related, tenantId, dedupeKey })`; no controller or route builds email.

```
send() ── check recipient + template data ── encrypt data ── EmailJob (platform DB, PENDING)
             │ invalid / incomplete / SMTP not configured -> FAILED at once (recorded, never "sent")
             ▼
email worker (every API instance, atomic claim + 2-min lease, EMAIL_WORKER_CONCURRENCY at once)
   render template (HTML + plain text) -> SMTP (pooled Nodemailer, TLS) -> SENT, data deleted
   temporary error (timeout, connection, 4xx, login) -> RETRYING, backoff 30 s / 2 min / 8 min ...
   permanent error (bad address, 5xx) or EMAIL_RETRY_LIMIT used -> FAILED, data deleted
   -> onDeliveryResult(relatedType) listeners: invitation emailStatus, customer invitation deliveryStatus
```

- **Outcome of send()**: `QUEUED` / `SENT` / `DUPLICATE` (accepted) or `FAILED` / `NOT_CONFIGURED` (not accepted).
  Accepted is not delivered: records show `QUEUED` until the worker reports `SENT` or `FAILED` (matched by job id,
  so an older email can't overwrite a newer one's status). `EMAIL_QUEUE_ENABLED=false` sends during the request.
- **Duplicates**: `dedupeKey` per business event (workspace ready per client, trial/plan notices per date, welcome
  per registration, Super Admin notices per job attempt): a repeated job run never emails twice.
- **What is stored** (`emailjobs`, deleted 90 days after finishing): template, recipient, subject, status, attempts,
  error category, SMTP reply code, message id, tenant and related record. The data (links, tokens, OTPs) only
  encrypted (AES-256-GCM, key derived from CREDENTIAL_ENCRYPTION_KEY) and only until the job finishes. Bodies are
  never stored; logs carry job id, template and category only.
- **Templates** (`email.registry.ts`, 23): account (verification, registration notice, password reset, password
  changed), workspace (invitation, reminder, welcome, workspace ready, trial reminder / ended, plan past due /
  suspended), Super Admin (provisioning failed, capacity, trial ended, cleanup eligible, smtp_test), customer app in en/hi/gu
  (invitation, OTP, reset code, password changed, account activated, agency linked). All values escaped, only
  http(s) links, HTML and plain text from the same content.
- **Design system** (`design/`): an email is a HERO (logo inside it, label pill, icon or status pill, display
  headline, introduction, pill button, optional product graphic in a second column) plus rounded SECTIONS
  ("01 / Label" kicker, title, blocks) on a soft canvas, max 640 px, columns stack on phones. Blocks: paragraph,
  button, one-time code (a cell per digit), invitation pass (monogram + facts), facts row, details, notice, steps
  (icons, dotted dividers), large stat, timeline, fallback link. Six patterns: A invitation (tinted, workspace or
  policies graphic, pass, next steps), B codes/verification (white, centred, no graphic), C security (white, icon,
  "was this not you?"), D welcome (mint, the one animation, first steps), E trial/plan status (stat + timeline,
  calm), F Super Admin (white, dense facts, no graphic). Tokens: `design/tokens.ts` (type scale, tints, icons).
- **Images**: `public/email-assets` — logo (brand kit), 15 line icons, 2 product graphics (workspace, policies),
  the welcome animation (`visual-welcome.gif`), and 4 PRODUCT DEMOS (`demo-team|policy|renewals|customer.gif`,
  `scripts/email-assets/demos.py`): framed walkthroughs of real Insuraa screens (a member joins, a policy PDF is
  read, a follow-up is completed, the customer app), 77-164 KB each, first frame = a complete screen (+ `.png`).
  Demos sit in FEATURE sections (tinted text card beside the framed demo, sides alternating, centred kicker and
  title) in welcome, workspace ready, invitations and the customer emails; onboarding heroes carry a 01/02/03
  contents index. Never in code, security or Super Admin emails. Generated ahead of time
  by `npm run email:assets` (Python + Pillow); no text inside images. Served at `/email-assets/*`.
  `EMAIL_ASSET_BASE_URL` (public https) -> hosted `<img>`; otherwise attached to each email (cid:).
- **Tests** (APP_ENV=test) never use SMTP: an in-memory capture (`outbox`), readable at `GET /api/dev/outbox`.
- **Developer tools** (never in production): `GET /api/dev/emails` gallery (every template, every language, HTML +
  text), `POST /api/dev/emails/<template>/send {"to"}` (localhost only, 20 per 10 min), `GET /api/dev/emails/jobs`;
  `npm run email:test -- --verify | --to you@x [--template name] [--lang gu]`; `npm run email:preview`.

## Folder map (backend `src/`)

```
config/        environment checks (env.schema.ts), database connection
core/          shared building blocks: auth tokens, middlewares, tenant DB connections, encryption
modules/
  auth/        login, registration, invitations accept, refresh, password reset (HTTP layer)
  platform/    everything in the platform database: users, tenants, memberships, invitations,
               sessions, email, billing, plans, audit, credentials, atlas (provisioning),
               staff (Insuraa's sales team) and crm (client notes, follow-ups, sales dashboards)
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
| `npm run test:integration` | database rules and tenant isolation; `customerIdentity.test.ts`: the customer app's invitations, sessions, multi-agency links and security rules over HTTP; `customerData.test.ts`: the customer app's read-only data (owner-only, staff-only fields hidden, family privacy, PDF headers, IDOR) and the staff app-access API |
| `npm run test:e2e` | login, roles, invitations, two clients kept apart; `npm run test:crm`: staff access limits, notes, follow-ups, assignment, activity tracking |
| `npm run test:workflow` | the whole system over HTTP with a mock Atlas (scenarios A–G) |
| `tests/unit/extraction.test.ts` (in `test:unit`) | AI policy extraction with generated PDFs and a mock OpenAI: 12-page limit on every path, credits, recovery, isolation |
| `tests/unit/autoSetup.test.ts` (in `test:unit`) | zero-touch save: customer from the PDF (PAN, pincode), matching by PAN, filling gaps, family tree, no duplicates, parallel saves, rollback, agents |
| `tests/unit/policyCredits.test.ts` (in `test:unit`) | policy credits: plan limit, agents' allocations and limits, refunds, parallel uploads and allocations, isolation, agents saving from their upload |
| `tests/unit/email.test.ts` (in `test:unit`) | email: every template/language (HTML + text, escaping, no codes in subjects), queue (retries, backoff, permanent failures, dedupe, encrypted payload, lease recovery), SMTP config and error classification |
| `tests/unit/generateModule.test.ts` (in `test:unit`) | `npm run make` on a temporary copy of the backend: layered files, tenant-scoped model registered in `tenantModels.ts`, the copy compiles |
