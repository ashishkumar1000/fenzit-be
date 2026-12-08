# Architecture — fenzit-be (Jobzo Backend)

## Executive Summary

`fenzit-be` is a **modular monolith** NestJS application. The codebase
organizes business capability around eight feature modules (`auth`, `skills`,
`customers`, `jobs`, `storage`, `webhooks`, `sync`, plus the `supabase` and
`health` infrastructure modules). All feature modules share a single
`SupabaseModule` that exposes a JWT-scoped Supabase client.

## Architecture Pattern

- **Pattern name:** Modular monolith with JWT-scoped per-request data access
- **Why monolith:** Single team, single deployment, single domain. The
  boundaries between owner vs technician functionality are role-based, not
  service-based.
- **Why per-request JWT client:** Tenancy is enforced by RLS, which depends on
  the JWT claim. Reusing a singleton client across requests would either (a)
  bypass RLS or (b) leak the previous tenant's data.

> **Implementation drift:** The original architecture plan (AR-2) called for
> an abstract repository pattern (`BaseRepository<T>` + `Supabase*Repository`
> implementations per domain). The actual code uses a **service-only** pattern
> (e.g. `jobs.service.ts`, `customers.service.ts`) without the abstract
> repository layer. This is a known deviation; see "Known Gaps / Drift" below.

## Module Dependency Graph

```
                  AppModule
                     │
   ┌─────────┬───────┼────────────────────────┐
   │         │       │                        │
AuthModule  JobsModule  CustomersModule  SyncModule  SkillsModule  WebhooksModule  HealthController
   │         │       │                        │
   └─────────┴───────┼────────────────────────┘
                     │
               SupabaseModule (shared — JWT-scoped client factory)
                     │
                  CacheModule (in-memory, OTP sessions)
```

Rules:

- Feature modules depend only on `SupabaseModule` and `CacheModule`.
- Feature modules do **not** import each other.
- `common/` provides decorators, guards, interceptors, filters — and is
  imported by every feature module.

## Core Cross-Cutting Concerns

### Authentication (`src/auth/`)

- **AR-8** — Phone OTP via in-memory `cache-manager` (NOT a DB table).
  Cache keys: `otp:session:{sessionId}` (5-min TTL), `otp:rate:{phone}` (10-min
  TTL). OTP stored as bcrypt hash. **Phase 1 single-instance constraint**
  — multi-instance needs Redis swap.
- **Phase 1 mock OTP — CLOSED 2026-10-02**: real verification
  (`bcrypt.compare` against the session hash) shipped; the W1 blocker is
  closed in deferred-work.md. Delivery went real 2026-10-15 (MSG91, below).
- **AR-7** — JWT signed with `@nestjs/jwt` using `SUPABASE_JWT_SECRET`,
  expiry **7 days**, shape `{ sub, tenantId, role, iat, exp }`.
- **AR-19** — `SmsDeliveryProvider` abstract port (template ID + named
  variables, shaped per CHANNEL). Dev/test uses `MockSmsDeliveryProvider`
  (logs the code); production rides `Msg91SmsDeliveryProvider` (MSG91 v5
  flow endpoint, DLT-approved template). WhatsApp BSP dropped from this
  phase's scope (PRD non-goal — SMS only).
- OTP session lifecycle: `pending` → `verified` → `consumed`; locked after
  5 failed attempts.
- Token refresh: re-mint on company setup (returns fresh JWT with `tenantId`).

### Authorization (`src/common/guards/`)

**AR-13** — Two **global** guards, applied in `app.module.ts` via `APP_GUARD`:

1. **`JwtAuthGuard`** — verifies the JWT on every request unless `@Public()` is
   set on the handler.
2. **`RolesGuard`** — checks `@Roles(Role.X)` metadata against JWT `role`
   claim. Returns `403` if mismatched.

### Data Access (`src/supabase/`)

**AR-3** — `SupabaseClientFactory`:

- DEFAULT-scoped singleton (the original plan said request-scoped; the
  implementation uses DEFAULT scope — see "Known Gaps / Drift").
- `factory.create(jwt)` returns a per-request client that sends the JWT in
  `Authorization` — this is what RLS reads.
- Repositories/services call `factory.create(jwt)` on every method; never
  store the client as a class property.

### Atomicity (`supabase/migrations/`)

**AR-10** — All multi-step mutations go through `supabase.rpc()` calls.
**Never** chain sequential `supabase.from()` calls for what must be atomic.
See [data-models.md](./data-models.md#atomic-rpcs) for the full RPC catalog.

> **Pre-existing drift:** `auth.service.ts → findOrCreateUser` has two
> sequential `.from()` calls (violates AR-10). Documented as a known
> deviation in deferred-work.md. Also flagged: `inviteTechnician()` does 3
> sequential DB round-trips without a transaction.

### Idempotency (`src/common/interceptors/`)

**AR-9** — `idempotency_log` Postgres table (`UNIQUE(key, tenant_id)`);
`IdempotencyInterceptor` reads `X-Idempotency-Key`, short-circuits on hit.
`pg_cron` cleanup runs hourly (migration 12 — it shipped with the idempotency
machinery in Story 3.5/3.6, predating Story 4.2).

### Error Handling (`src/common/filters/`)

**AR-14** — `GlobalExceptionFilter` (registered via `APP_FILTER`) enforces
a single error shape:

```json
{ "statusCode": 422, "error_code": "VALIDATION_ERROR", "message": "..." }
```

Validation errors return `422` (via `ValidationPipe.errorHttpStatusCode`).
`ErrorCode` enum lives in `src/common/enums/error-code.enum.ts`.

> **Drift:** the filter emits `message` verbatim, but `ValidationPipe`
> produces `message: string[]`. Validation bodies therefore carry an array
> rather than a single string — needs error-contract pass.

### Logging & Observability

**AR-15** — `LoggingInterceptor` (`APP_INTERCEPTOR`) logs structured JSON on
response with `correlation_id`, `session_id`, `user_id`, `tenant_id`,
`route`, `http_status`, `duration_ms`. Phase 1 logs go to the runtime stdout
(DO log viewer once deployed); **no Sentry yet**.

**Correlation context (story 13.1)** — every request carries a correlation
id; every log line carries it.

- **Headers:** the app sends `X-Correlation-ID` (UUID v4, one per request,
  stable across retries) and `X-Session-ID` (UUID, one per app sitting) on
  every request (fenzit-app, story 13.2). The backend accepts any UUID
  version (8-4-4-4-12 hex) — v4 is the app's convention, not a validation
  requirement.
- **CorrelationInterceptor** (first `APP_INTERCEPTOR`, before
  `LoggingInterceptor`): accepts a header only if it matches a UUID regex
  (8-4-4-4-12 hex, ≤64 chars) — anything else is rejected and regenerated;
  the raw header value is never logged or echoed. Missing/invalid
  `x-correlation-id` → server mints `crypto.randomUUID()`. Missing/invalid
  `x-session-id` → the field is simply absent (session is client-owned; the
  backend never fabricates one). A session header that arrived but failed
  validation logs a warning (without the raw value); a missing one stays
  silent.
- **Echo:** every response that passes the interceptor chain carries
  `x-correlation-id`; `x-session-id` is echoed only when a valid one
  arrived. Responses that never reach the interceptors — a guard rejection
  (401/403) or a 404 route — carry no echo; accepted caveat (the app mints
  the id, so it knows what it sent, and these are exactly the responses it
  can identify by status).
- **Context propagation:** `AsyncLocalStorage` (`src/common/correlation/`)
  holds `{correlationId, sessionId, userId, tenantId}`;
  `CorrelationLogger` (a `ConsoleLogger` subclass wired via
  `app.useLogger()` in `main.ts`) merges it into EVERY `Logger.*` line —
  existing `new Logger(...)` call sites unchanged; lines without context
  (boot, workers outside a job) stay clean.
- **Access log fields** (one-line JSON): `correlation_id`, `session_id`,
  `user_id`, `tenant_id`, `route`, `http_status`, `duration_ms`. The legacy
  `request_id`/`x-request-id` mechanism is retired (no consumers existed).
- **Worker:** `ReportWorker` runs each job inside its own correlation scope
  with a fresh per-job `correlationId`, seeded with the claimed row's
  `tenant_id`/`requested_by` once the claim lands (ALS does not cross the
  queue boundary; `reportRequestId` keeps identifying the job domain-wise).
- **Out of scope:** outbound propagation to third parties (Google Places,
  R2, Supabase REST) — those calls are not ours to correlate.

## Domain Model

```
Tenant (1) ── (N) User (owners + technicians)
Tenant (1) ── (N) Customer
Tenant (1) ── (N) Job ── (1) Customer
                  Job  ── (1) Technician
                  Job  ── (N) ActivityLog (append-only)
                  Job  ── (N) Attachment
                  Job  ── (N) AttachmentUpload (pre-confirm)

Skill (global catalog, developer-seeded)
WorkflowTemplate (global, developer-seeded; per skill + version)
Technician (N) ── (N) Skill  (via user_skills)
Job (N) ── (1) Skill  (jobs.skill_id, Story 4.3)
Job (N) ── (1) WorkflowTemplate  (template stamp resolved in create_job_with_log)
```

## Workflow State Machine

Jobs move through the **stamped workflow template** (Story 4.4): the job's
`workflow_template_id`/`workflow_template_version` identify one
`workflow_templates.steps` row, whose ordered steps ARE the chain — the only
legal advance is the template's first not-yet-completed step (no skipping; no
job-level photo/signature flags — those are step attributes
`requires_photo`/`requires_signature` the frontend reads). `jobs.current_step`
stores the pointer (NULL until the first advance); a corrupt `current_step`
(absent from the template) rejects every advance with `422` and is never
reset. Out-of-order transitions return `422`.

```
scheduled ─▶ [in_progress] ─▶ [completed]
     │             │
     └─▶ cancelled └─▶ cancelled (in_progress can also cancel)
```

A step's `sets_status` attribute drives the job status (`in_progress` starts
the job, `completed` finishes it and stamps `completed_at`). Each advance is
atomic via the `advance_workflow_step` RPC (compare-and-set on
`current_step`). When a technician confirms the job's first photo, the
`confirm_attachment` RPC itself advances to the template's
`advances_on: 'photo_confirm'` step in the same transaction — but only when
the job's `current_step` is that step's immediate template predecessor
(compare-and-set; a photo-optional job — current step not at the
predecessor — is silently skipped, and a missing template row is logged and
skipped). PT409 on a raced/terminal job is swallowed and logged — the
attachment always commits. **Known gap (accepted):** on the Cloudflare
Worker path the confirm runs with a NULL actor, and `advance_workflow_step`'s
owner-notification guard (`owner_id <> actor`) filters every row when the
actor is NULL — the advance and activity log commit correctly, but the owner
notification is skipped for Worker-path first-photo confirms. The primary app
path notifies as specified.

## Sync Architecture (Epic 4)

- **Outbound:** Technician app polls `POST /api/v1/sync` with its last
  `server_time`. Server returns jobs assigned to this technician changed
  since that timestamp + IDs of jobs that were deleted (rare).
- **Inbound action replay:** Owner → technician actions are posted to endpoints
  guarded by `IdempotencyInterceptor` + `idempotency_log` table for 24h replay
  protection.
- **Conflict resolution:** Attachment confirm uses the `confirm_attachment`
  RPC (migrations 16 and 20/21) — server-side, not client-driven.

## File Upload Architecture

Two-phase presigned PUT to Cloudflare R2:

```
1. POST /api/v1/jobs/:id/attachments → backend mints R2 presigned URL,
   inserts attachment_uploads row, returns {uploadId, uploadUrl}

2. Mobile app PUTs the file directly to R2 using the presigned URL.

3. POST /api/v1/jobs/:id/attachments/:uploadId/confirm → backend calls the
   confirm_attachment RPC (atomic; also auto-advances the workflow on the
   template's photo_confirm step — Story 4.4). Returns 200 or 410 (expired).

4. (Optional) Cloudflare Worker sends a storage event to
   POST /internal/webhooks/storage → backend reconciles.
```

We never accept uploads through the backend itself (`@fastify/multipart` is
NOT used). This keeps the API horizontally scalable without sticky sessions.

## Configuration

- `.env` validated at boot by `Joi` schema in `app.module.ts`.
- Missing/invalid values **fail fast** — the process exits with a clear
  validation error.
- `NODE_ENV=production` disables Swagger.

## Process Model

- Single Node.js process (Bun runtime).
- No background workers in the API process. Scheduled work (e.g. `pg_cron`
  purge of `idempotency_log`) runs in Postgres.
- All long-running operations are issued as RPCs against Postgres.

## Decision Records (Architectural Choices — AR-1 through AR-23)

Per `fenzit-meta/docs/repos/fenzit-be/bmad-history/planning-artifacts/epics.md` lines 71-115. The high-impact
rules:

|    AR | Title                                                                                                 | Status                                                                                    |
| ----: | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
|  AR-1 | NestJS v11 + Fastify + Bun v1.3.13 scaffold                                                           | ✅                                                                                        |
|  AR-2 | **Abstract repository pattern per domain**                                                            | ⚠️ **Drifted** — code uses services directly                                              |
|  AR-3 | `SupabaseClientFactory` DEFAULT-scoped singleton                                                      | ✅                                                                                        |
|  AR-4 | Cloudflare R2 (not Supabase Storage) via abstract `StorageRepository`                                 | ⚠️ **Drifted** — code has `StorageService`, not the abstract repo                         |
|  AR-5 | Direct mobile upload → R2 → Queue → Worker → webhook                                                  | ⚠️ **Drifted** — Worker Queue binding commented out; uses both webhook AND client confirm |
|  AR-6 | Cloudflare Worker with `wrangler.toml` retries + DLQ                                                  | ⚠️ **Partial** — Queue binding commented (Free plan); config deferred                     |
|  AR-7 | Custom JWT signed with `SUPABASE_JWT_SECRET`, 7-day expiry                                            | ✅                                                                                        |
|  AR-8 | OTP sessions in `cache-manager`, bcrypt-hashed                                                        | ✅                                                                                        |
|  AR-9 | Idempotency via `idempotency_log` table, `pg_cron` cleanup                                            | ✅                                                                                        |
| AR-10 | Atomic activity log writes via `supabase.rpc()`                                                       | ⚠️ **Violated** in `findOrCreateUser` + `inviteTechnician()`                              |
| AR-11 | SQL migrations in `supabase/migrations/`, applied via MCP                                             | ✅                                                                                        |
| AR-12 | Job number via `job_sequences` counter + `increment_job_counter` RPC                                  | ✅                                                                                        |
| AR-13 | Global `JwtAuthGuard` + `RolesGuard` via `APP_GUARD`; `@Public()`                                     | ✅                                                                                        |
| AR-14 | `GlobalExceptionFilter` + `ErrorCode` enum, single error shape                                        | ⚠️ **Partial** — `message` array vs string inconsistency                                  |
| AR-15 | `LoggingInterceptor` via `APP_INTERCEPTOR`, correlation-aware JSON logs (13.1)                        | ✅                                                                                        |
| AR-16 | IST day range utility (`src/common/utils/ist-day-range.util.ts`)                                      | ✅                                                                                        |
| AR-17 | `@nestjs/config` + Joi schema validation                                                              | ✅                                                                                        |
| AR-18 | Dockerfile + GitHub Actions CI + DigitalOcean App Platform                                            | ❌ **Not in repo** — planned for pre-launch                                               |
| AR-19 | `SmsDeliveryProvider` port; `MockSmsDeliveryProvider` dev/test, `Msg91SmsDeliveryProvider` production | ✅                                                                                        |
| AR-20 | RLS cross-tenant isolation test (mandatory, blocks launch)                                            | ⚠️ **Test exists, always skipped in CI** — needs DB infra                                 |
| AR-21 | `@fastify/multipart` for file upload handling                                                         | ❌ **Not used** — code uses presigned PUT only                                            |
| AR-22 | Trailing-slash Fastify vulnerability mitigation                                                       | ✅ (`ignoreTrailingSlash: true` on adapter)                                               |
| AR-23 | `OtpSessionStore` abstract + `InMemoryOtpSessionStore`                                                | ✅                                                                                        |

> Source: `fenzit-meta/docs/repos/fenzit-be/bmad-history/planning-artifacts/epics.md` lines 71-115.

## Epic Coverage Map

The original four epics (foundation, customers, job lifecycle, offline sync)
are delivered; the skill-driven workflow redesign (Epic 4 in the current
meta-repo plan, Stories 4.1–4.5) re-cut the skills model and the workflow
engine on top of them:

|         Epic | Title                                   | Module(s)                                                                                                                                | FRs             | Status       |
| -----------: | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------ |
|            1 | Project Foundation & Authentication     | `auth/`, `skills/`, `tenants/`, `common/`, `supabase/`                                                                                   | FR-1..5         | ✅ delivered |
|            2 | Customer Management                     | `customers/`                                                                                                                             | FR-13..15       | ✅ delivered |
|            3 | Job Lifecycle                           | `jobs/`, `storage/`, `webhooks/`                                                                                                         | FR-6..12        | ✅ delivered |
|            4 | Offline-First Mobile Sync               | `sync/`, plus `idempotency_log` + `pg_cron` cleanup                                                                                      | FR-16..18       | ✅ delivered |
| 4 (redesign) | Skill-driven workflow (Stories 4.1–4.5) | `skills/` (global catalog), `jobs/` (skill-tagged + stamped template), `workflow_templates` engine, sync payload + job-history skillName | FR-6..12 re-cut | ✅ delivered |

Story 4.1 moved skills to a global developer-seeded catalog; Story 4.2 cut
technician skills over to it; Story 4.3 introduced `workflow_templates` and
skill-tagged jobs; Story 4.4 shipped the generic workflow engine (template
steps, flags removed, attachment auto-advance); Story 4.5 widened every job
read surface with `skill` + `workflowTemplate` + `currentStepIndex` and
finished the docs/test cutover. Retrospectives exist for Epic 1
(`epic-1-retro-2026-06-20.md`) and Epic 2 (`epic-2-retro-2026-06-21.md`); no
retro yet for the original Epic 3 (job lifecycle), the original Epic 4
(offline sync), or the Epic 4 redesign stories (4.1–4.5).

## FR Coverage (all 18 FRs)

| FR                          | Epic | Implementation file(s)                                                                       |
| --------------------------- | ---- | -------------------------------------------------------------------------------------------- |
| FR-1 Mock OTP send          | 1    | `auth/auth.controller.ts`, `mock-otp-delivery.provider.ts`, `in-memory-otp-session.store.ts` |
| FR-2 OTP verify + JWT       | 1    | `auth/auth.service.ts`, `jwt-auth.guard.ts`                                                  |
| FR-3 Tenant onboarding      | 1    | `auth/auth.controller.ts` (POST /company), `rpc setup_tenant_for_owner`                      |
| FR-4 Technician invite      | 1    | `auth/auth.controller.ts` (POST /invite), `auth.service.ts`                                  |
| FR-5 JWT + RBAC             | 1    | `jwt-auth.guard.ts`, `roles.guard.ts`, `current-user.decorator.ts`                           |
| FR-6 Create job             | 3    | `jobs.service.ts`, `rpc create_job_with_log`                                                 |
| FR-7 List jobs              | 3    | `jobs.controller.ts`, `jobs.service.ts` (cursor + IST day)                                   |
| FR-8 Job detail             | 3    | `jobs.service.ts`, `attachments.service.ts` (presigned GET URLs)                             |
| FR-9 Edit/cancel            | 3    | `jobs.service.ts`, `rpc update_job_with_log`                                                 |
| FR-10 Workflow advance      | 3    | `workflow.service.ts`, `rpc advance_workflow_step`, `IdempotencyInterceptor`                 |
| FR-11 Activity log          | 3    | All RPCs (Postgres-side, append-only)                                                        |
| FR-12 Attachments           | 3    | `attachments.service.ts`, `storage/storage.service.ts`, `webhooks.controller.ts`             |
| FR-13 Create customer       | 2    | `customers.controller.ts`, `customers.service.ts`                                            |
| FR-14 List/search customers | 2    | `customers.controller.ts`, `customers.service.ts`                                            |
| FR-15 Customer detail       | 2    | `customers.controller.ts` (GET /:id)                                                         |
| FR-16 Delta sync            | 4    | `sync/sync.controller.ts`, `sync.service.ts`, `idx_jobs_tenant_updated_at`                   |
| FR-17 Idempotent replay     | 4    | `IdempotencyInterceptor`, `idempotency_log`, `pg_cron` (migration 12)                        |
| FR-18 Conflict resolution   | 4    | `confirm_attachment` (migration 16), conflict-fix re-issue (migrations 20/21)                |

## Known Gaps / Drift (pre-launch blockers)

These are tracked in `fenzit-meta/docs/repos/fenzit-be/bmad-history/implementation-artifacts/deferred-work.md`
and `fenzit-meta/docs/repos/fenzit-be/bmad-history/implementation-artifacts/epic-2-retro-2026-06-21.md`.

### Pre-launch blockers (must fix before production)

- **Mock OTP (W1)** — `verifyOtp` has `isValid = true` hardcoded. OTP code is
  never actually verified. Replace with `bcrypt.compare` before any real
  deployment.
- **`createAdmin()` bypasses RLS (C1)** — `CustomersService.createCustomer()`
  uses the service-role client, which bypasses RLS. Tenant isolation rests on
  app-layer `tenant_id` assignment. Same pattern in skills/auth. Revisit
  when RLS is enforced before launch.
- **AR-20 RLS isolation test skipped in CI** — infrastructure gap; CI has
  no DB. Test exists in `test/integration/rls-isolation.integration.spec.ts`
  but is always skipped.
- **AR-10 violations** — `findOrCreateUser` does 2 sequential `.from()`
  calls; `inviteTechnician()` does 3 sequential round-trips. Pre-existing.
- **AR-18 missing in repo** — no Dockerfile, no GitHub Actions workflow,
  no DO App Platform config. Plan calls for these but they aren't committed
  yet.
- **`sizeBytes` client-trusted (A2)** — attachment size is client-supplied;
  should be derived server-side via `HeadObjectCommand` on R2.
- **Idempotency replay can return stale presigned URL (CR3.6-1)** — 24h
  replay window > 15-min presigned URL TTL → 200 with dead URL.

### Phase 2 deferred (not launch-blocking)

- AR-21 (`@fastify/multipart`) — never shipped; presigned PUT only.
- AR-6 worker Queue binding — commented in `wrangler.toml` (Free plan).
- AR-4 abstract `StorageRepository` — code uses `StorageService` directly.
- AR-2 abstract repository pattern — code uses services directly.
- Unbounded TEXT columns (C2) — `customers.name/address/city`,
  `tenants.company_name/address/upi_vpa`, `jobs.description/notes_for_technician`.
- GSTIN regex doesn't validate state-code prefix (1.3 review).
- `users.tenant_id` not re-linked on idempotent re-call (1.3 review).
- No cleanup job for expired `attachment_uploads` rows (A3).
- No R2 object cleanup on abandoned uploads (A4).
- `ErrorCode` filter casts `message` as string but `ValidationPipe` produces
  `string[]` (CR3 from Epic 3.5).

## Anti-Patterns to Avoid

- ❌ Using `jose` or `jsonwebtoken` directly — use `@nestjs/jwt`
- ❌ Adding `@fastify/multipart` — uploads are presigned only
- ❌ Bypassing RLS in tests with service role — use real JWTs
- ❌ Sequential `supabase.from()` calls for related writes — use RPC
- ❌ Writing migrations as ad-hoc SQL — apply via Supabase MCP only
- ❌ Adding cross-feature-module imports — use `common/` for shared concerns
