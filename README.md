# fenzit-be — Jobzo Backend

[![Render deploy](https://github.com/ashishkumar1000/fenzit-be/actions/workflows/render-status.yml/badge.svg?label=deploy&event=push)](https://github.com/ashishkumar1000/fenzit-be/actions/workflows/render-status.yml)
[![Coverage](https://github.com/ashishkumar1000/fenzit-be/actions/workflows/coverage.yml/badge.svg?branch=main)](https://github.com/ashishkumar1000/fenzit-be/actions/workflows/coverage.yml)

[![codecov](https://codecov.io/gh/ashishkumar1000/fenzit-be/branch/main/graph/badge.svg)](https://app.codecov.io/gh/ashishkumar1000/fenzit-be)

Field-service management backend for Indian HVAC / pest-control technician
dispatch. A multi-tenant NestJS API that handles phone-OTP authentication,
company onboarding, customer & job management, technician workflow, R2
attachment uploads, and offline sync for the mobile apps.

> **Status:** Active development. All four planned epics delivered:
> **Epic 1** (auth/tenancy), **Epic 2** (customers), **Epic 3** (job lifecycle),
> **Epic 4** (offline sync). Phase 1 only — see _Phase 1 vs Production Status_
> in [Development Guide](./docs/development-guide.md#phase-1-vs-production-status)
> for pre-launch blockers.

## Stack

| Concern        | Choice                                            |
| -------------- | ------------------------------------------------- |
| Runtime        | Bun ≥ 1.4.5 (canary for `bun lint`)               |
| Framework      | NestJS v11 on Fastify v5                          |
| Language       | TypeScript 5.7 (NodeNext ESM)                     |
| Database       | Supabase Postgres (RLS on every table)            |
| Cache          | `@nestjs/cache-manager` (in-memory, OTP sessions) |
| Auth           | Phone OTP → custom JWT (`@nestjs/jwt`, 7d)        |
| Object storage | Cloudflare R2 (presigned PUT)                     |
| API docs       | Swagger UI at `/api/docs` (non-prod only)         |
| Tests          | Jest + ts-jest + supertest                        |

## Testing and coverage

`bun run test:cov` runs the unit suite and writes `coverage/lcov.info` plus `coverage/lcov-report/index.html`; the full script list is under [Scripts](#scripts). To measure one file, append it: `bun run test:cov -- src/payroll/salary-export.spec.ts`.

Coverage runs on every push to `main` in the [coverage workflow](https://github.com/ashishkumar1000/fenzit-be/actions/workflows/coverage.yml). Each run shows the totals on its own page and attaches the full HTML report as the **coverage-html** artifact. The full report is also published at **https://ashishkumar1000.github.io/fenzit-be/**. The [Codecov dashboard](https://app.codecov.io/gh/ashishkumar1000/fenzit-be) tracks the trend once `CODECOV_TOKEN` is added as a repository secret (Codecov requires a token even for public repos).

The percentage counts `src/` TypeScript only — specs, test helpers, modules and `main.ts` are excluded. The Jest threshold is a fixed floor at the first measured run (**lines 79.8 / statements 79.3 / branches 70.8 / functions 73.1**), so a local run cannot regress past it. The ratchet itself lives in the repo: `coverage-baseline.json` holds the highest totals measured so far, `bun run coverage:check` fails with the delta when a run comes in below them, and the coverage workflow raises the file with a bot commit whenever a run improves — so the benchmark only ever moves up. `gh run download <run-id> -n coverage-html` pulls the report from CI.

## Project Documentation

Start here: **[docs/index.md](./docs/index.md)**

- [Project Overview](./docs/project-overview.md)
- [Architecture](./docs/architecture.md) — modular monolith, AR-* rules
- [Source Tree Analysis](./docs/source-tree-analysis.md)
- [API Contracts](./docs/api-contracts.md) — all endpoints with bodies + responses
- [Data Models](./docs/data-models.md) — 13 tables + 6 atomic RPCs
- [Development Guide](./docs/development-guide.md) — setup, scripts, testing

Planning artifacts (BMAD, moved to the fenzit-meta repo): `fenzit-meta/docs/repos/fenzit-be/bmad-history/planning-artifacts/`

## Quickstart

```bash
# 1. Install dependencies
bun install

# 2. Configure environment
cp .env.example .env
# Then fill in real Supabase + Cloudflare R2 + WORKER_WEBHOOK_SECRET values.
# All vars are validated at boot by Joi; missing values fail fast.

# 3. Apply database migrations
# Use the Supabase MCP — see project-context.md for the rules.
# Never run migrations via raw psql outside of a migration file.

# 4. Start dev server (watch mode)
bun run start:dev
```

API is mounted at `http://localhost:3000/api/v1`. Swagger UI is at
`http://localhost:3000/api/docs` in non-production environments. Liveness
probe at `GET /health`.

## Scripts

| Script                              | Purpose                                                                                                                                                                                                                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run start`                     | Production-style start (no watch)                                                                                                                                                                                                                                          |
| `bun run start:dev`                 | Watch mode (recommended for dev)                                                                                                                                                                                                                                           |
| `bun run start:debug`               | Watch + Node inspector                                                                                                                                                                                                                                                     |
| `bun run start:prod`                | Run pre-built `dist/src/main`                                                                                                                                                                                                                                              |
| `bun run build`                     | Compile TypeScript → `dist/`                                                                                                                                                                                                                                               |
| `bun run lint`                      | `bun lint`, type-aware, fix mode; needs a canary Bun                                                                                                                                                                                                                       |
| `bun run format`                    | `bun fmt`                                                                                                                                                                                                                                                                  |
| `bun run test`                      | Unit tests (Jest, `*.spec.ts` under `src/`)                                                                                                                                                                                                                                |
| `bun run test:cov`                  | Coverage report → `coverage/`                                                                                                                                                                                                                                              |
| `bun run test:e2e`                  | E2E + integration suite (uses `test/jest-e2e.json`)                                                                                                                                                                                                                        |
| `bun run test:e2e -- rls-isolation` | **Hard launch blocker** for any RLS change (AR-20)                                                                                                                                                                                                                         |
| `bun run test:e2e:real`             | Same suite with the real-DB probes enabled — requires real **Node** (not Bun) + a `.env` with `SUPABASE_URL`/`SUPABASE_SERVICE_KEY`; loads env via `node --env-file=.env`. If your terminal resolves `node` to Bun, run `nvm use` first (the script guards and tells you). |

## Project Structure

```
src/
├── main.ts                 # Bootstrap (Fastify, /api/v1 prefix, Swagger)
├── app.module.ts           # Root module + global guards/filters/interceptors
├── auth/                   # OTP, JWT, invite, company setup
├── customers/              # Owner-side customer CRUD
├── jobs/                   # Job lifecycle, workflow steps, attachments
├── skills/                 # Per-tenant skill catalog
├── storage/                # R2 storage primitives
├── sync/                   # Technician delta sync (Epic 4)
├── webhooks/               # Cloudflare Worker storage events (HMAC-verified)
├── tenants/                # Tenant entities (used by auth)
├── supabase/               # SupabaseModule — per-request JWT client factory
├── common/                 # Shared decorators, guards, interceptors, filters, correlation
└── health/                 # Public liveness probe

supabase/migrations/        # 22 SQL migrations — schema, RLS, atomic RPCs
test/                       # E2E + integration suites (incl. RLS isolation)
docs/                       # ← Full project documentation
```

See [docs/source-tree-analysis.md](./docs/source-tree-analysis.md) for an
annotated tree.

## Hard Rules (non-obvious — read before contributing)

These come from `fenzit-meta/docs/repos/fenzit-be/bmad-history/planning-artifacts/epics.md` (AR-* lines 71-115):

- **AR-7** — Custom JWT signed with `SUPABASE_JWT_SECRET`, 7-day expiry.
- **AR-8** — OTP sessions live in `cache-manager` (in-memory), **not** a DB table.
- **AR-9** — Idempotency via `idempotency_log` table (UNIQUE on `key, tenant_id`),
  cleaned by `pg_cron` after 24 hours.
- **AR-10** — Multi-step mutations go through `supabase.rpc()`. **Never** two
  sequential `supabase.from()` calls for what must be atomic.
  _(Violations exist in `findOrCreateUser` + `inviteTechnician` — pre-existing,
  see deferred-work.md.)_
- **AR-13** — `JwtAuthGuard` + `RolesGuard` are global; `@Public()` bypasses.
- **AR-17** — All required env vars validated at boot via Joi; missing values
  crash the process with a descriptive error.
- **AR-20** — `test/integration/rls-isolation.integration.spec.ts` must pass
  before any merge that touches RLS, RPCs, or any tenant-scoped table.
  _(Always skipped in CI today — see deferred-work.md infra gap.)_
- **AR-22** — Fastify `ignoreTrailingSlash` is on so POST/PUT bodies survive
  path normalization (a 301 would drop them).
- **No `@fastify/multipart`** — uploads are presigned PUT to R2 only.
- **No `jose` / `jsonwebtoken`** — use `@nestjs/jwt`.
- **No service-role-bypass in tests** — always use a real JWT.
- **No raw SQL outside migrations** — apply via Supabase MCP only.

Full rationale: `fenzit-meta/docs/repos/fenzit-be/bmad-history/planning-artifacts/architecture.md` and
`fenzit-meta/docs/repos/fenzit-be/bmad-history/planning-artifacts/epics.md`.

## Environment Variables

All required, validated at boot by `Joi` (see `src/app.module.ts`).

| Var                                                                    | Required                    | Purpose                                     |
| ---------------------------------------------------------------------- | --------------------------- | ------------------------------------------- |
| `NODE_ENV`                                                             | yes (default `development`) | Toggles Swagger UI                          |
| `PORT`                                                                 | yes (default `3000`)        | Listen port                                 |
| `SUPABASE_URL`                                                         | yes                         | Project URL                                 |
| `SUPABASE_ANON_KEY`                                                    | yes                         | Public anon key                             |
| `SUPABASE_JWT_SECRET`                                                  | yes (≥32 chars)             | HMAC secret for JWT signing                 |
| `SUPABASE_SERVICE_ROLE_KEY`                                            | yes                         | Service role key (RLS-bypass for RPCs)      |
| `CLOUDFLARE_R2_ACCOUNT_ID` / `_ACCESS_KEY` / `_SECRET_KEY` / `_BUCKET` | yes                         | R2 credentials                              |
| `WORKER_WEBHOOK_SECRET`                                                | yes (≥32 chars)             | HMAC for `/internal/webhooks/storage`       |
| `MAX_ATTACHMENT_SIZE_BYTES`                                            | no                          | Cap on client-reported size (default 50 MB) |

## Deploy Status on GitHub

Pushes to `main` autodeploy on Render. Render does not post status back to
GitHub, so `.github/workflows/render-status.yml` polls the Render API every
5s until the deploy for the pushed commit is live/failed and writes a
`render/deploy` commit status (green tick / red cross on the commit, with a
link to the Render dashboard).

Requires one repo secret: `RENDER_API_KEY` (Render Dashboard → Account
Settings → API Keys). The service is resolved by name from `render.yaml`.
Commits containing `[skip render]` skip the deploy; the workflow exits
without posting a status.

## License

UNLICENSED — private project.
