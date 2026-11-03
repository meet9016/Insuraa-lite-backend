# Backend code conventions

Function-based controllers and services. Business rules live in services; routes and controllers stay thin.
New tenant modules can be scaffolded with `npm run make <name>`, which follows everything below.

## Layers

| Layer | File | Does | Never does |
|---|---|---|---|
| Routes | `x.routes.ts` | Endpoints, auth / role / permission middleware, `validate({ body, query, params })`, `asyncHandler(XController.fn)` | Business logic, database queries |
| Controllers | `x.controller.ts` | Read the validated request and the auth / tenant context (`req.auth`, `req.tenant`, `req.membership`, `req.permissions`); call a service; reply with `ApiResponse` (or stream a file) | Business rules, database queries |
| Services | `x.service.ts` | Business rules, database access, tenant isolation, transactions (`withTransaction`), external APIs, calls to other services, audit entries | Read `req` / `res` |
| Validation | `x.validation.ts` | Zod schemas and their `z.infer` types | Logic |
| Models | `x.model.ts` | Mongoose interface, schema, indexes, hooks, plugins | Business rules |

## Exports

Controllers and services export named functions. No classes used as containers for static methods, no default exports.

```ts
// claim.service.ts
export const list = async (q: ListClaimsQuery) => { /* ... */ };

// claim.controller.ts
import * as ClaimService from './claim.service.js';

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await ClaimService.list(validatedQuery<ListClaimsQuery>(req));
  ApiResponse.success(res, 'Claims', r.claims, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};
```

- A service calls its own functions directly (`get(id)`, not `ClaimService.get(id)`).
- Helpers used only inside one module are plain, non-exported functions.
- A function that only forwards another module's function is re-exported under the existing public name, e.g. in `provisioning.service.ts`: `export { requestCleanup as cleanup } from './provisioning/cleanup.js'`.

## Imports

Import a controller or service as a namespace named after the module:

```ts
import * as PlanService from './plan.service.js';
import * as PlanController from './plan.controller.js';

router.get('/', asyncHandler(PlanController.list));
```

This keeps call sites readable (`PlanService.listPublic()`), avoids clashes between functions of the same name in a controller and a service (`list`, `get`, `create`), and keeps the `.js` extension that NodeNext ES modules need. Types and other values from the same file use a second, named import:

```ts
import * as TeamService from './team.service.js';
import { TeamActor } from './team.service.js';
```

Models, validation schemas and utilities use ordinary named imports.

## Validated input

`validate()` runs Zod and replaces `req.body`, `req.query` and `req.params` with the parsed values. Controllers read the query with `validatedQuery<T>(req)` (`core/http/validatedRequest.ts`), where `T` is the `z.infer` type exported next to the schema the route validates with (e.g. `ListPoliciesQuery`). Do not cast `req.query` with `as never` or `as unknown as`.

## Tenant data and platform data

There are two kinds of models, and they are accessed differently.

| | Tenant data (each client's own data) | Platform data |
|---|---|---|
| Examples | customers, policies, claims, staff profiles, insurers and plans | users, tenants, memberships, sessions, invitations, plans, billing, audit, Atlas registry, jobs |
| Where it lives | the client's own database (READY), or the shared collections for `LEGACY_SHARED` clients | the platform database |
| Model file exports | interface + schema with `tenantScopePlugin` and `tenantId` first in every index | interface + `model(...)` |
| Registered in | `core/db/tenantModels.ts` (`TenantModels`, `SCHEMAS`, `modelsFor`); `TENANT_MODEL_NAMES` then drives tenant database setup and the legacy-data migration | the model file itself |
| Accessed from services with | `tenantModels().Customer` (the current request's models, chosen by `tenantContext()`; throws outside a tenant request) | the imported model, with `tenantId` passed explicitly in every filter |

- Never read `tenantId` from the body, query or headers: it comes from the token through `tenantContext()`.
- The older tenant models (`customer.model.ts`) still also export a model on the shared connection, for `LEGACY_SHARED` clients, the migration and tests. Request code always uses `tenantModels()`; new tenant models (and the generator) export the schema only.

## Classes that stay classes

Use a class only for real state or a lifecycle. These are classes on purpose:

| Kind | Classes | Why |
|---|---|---|
| Errors | `ApiError`, `CredentialCryptoError`, `TenantIdentityError`, `AtlasApiError`, `OrganizationConfigError`, `RegistryIntegrityError`, `ProvisioningError`, `AiError`, `InvalidAiResponse`, `PdfError`, `MigrationError`; in `extraction.worker.ts`: `Cancelled`, `LeaseLost`, `Failure` | `Error` subclasses, matched with `instanceof` |
| Response shape | `ApiResponse` | the `{ success, message, data, meta }` body and its `success` / `created` helpers |
| State | `TenantConnectionManager` (`core/db/tenantConnections.ts`) | per-tenant connection cache, connections being opened, idle sweeper |
| | `CredentialCipher` | the key set (current and older versions) built in its constructor |
| | `AtlasClient` | OAuth token cache; fetch, timeout and retry settings injected per instance |
| Lifecycle | `ProvisioningWorker`, `ExtractionWorker` | timers, leases, heartbeat, start / stop |
| Swappable implementations | `LocalDiskStore` (`TempFileStore`), `LocalDocumentStore` (`DocumentStore`), `OutboxTransport` / `DisabledTransport` (email), `SmsOutbox` / `DisabledSms`, `DevAcceptVerifier` / `DisabledVerifier` (GST) | implement an interface; some keep state (an outbox's messages); tests replace them with `setEmailTransport`, `setSmsTransport`, `setGstVerifier`, `setPincodeLookup` |

## Tests

- Tests import a service module whole: `m.SessionService = await import('.../session.service.js')`, then call `m.SessionService.rotate(...)`.
- ES module exports cannot be reassigned. To simulate a failure or a race, replace a method on a lower-level object that is still mutable, usually a Mongoose model method used at exactly that point, keep the real service running, and restore it in `finally` (see `refresh.test.ts` and `registration.test.ts` #6).
- When a check depends on a background side effect, wait for that side effect itself with the suite's polling helper (`waitFor` / `tick`), not for an earlier state and not with a fixed sleep.
