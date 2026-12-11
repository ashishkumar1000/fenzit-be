-- Hygiene after the 2026-12-11 production DB review. Two index changes, no
-- functions and no RLS edits. The notifications index below is itself replaced
-- by 20261211000003, because query plans are behaviour too.
--
-- 1. public.notifications had no index whose leading column is tenant_id, so
--    every tenant-only delete seq-scanned it. The shapes measured in
--    pg_stat_statements were `tenant_id = any($1)` (544 calls, 25.15 ms mean),
--    `tenant_id = $1` (25 calls) and `tenant_id = $1 or user_id = any($2)`
--    (57 calls). The super-admin purge deletes a company's notifications with
--    `tenant_id = $1` alone (scripts/super/purge.ts, byTenant mode); the
--    PostgREST and mixed shapes come from callers outside this repo. Note that
--    the `notifications|tenant_id|tenants` row in purge.ts's EXPECTED_EDGES is
--    the FK graph, not a delete: that FK is NO ACTION, so removing a tenant
--    errors rather than cascading into this table. The inbox read is a
--    different shape (tenant_id AND user_id, ordered by created_at) and is not
--    this index's business.
--
-- 2. leave_types_tenant_name_idx duplicates leave_types_tenant_name_uq
--    exactly (both btree (tenant_id, name)); the unique index keeps the
--    constraint and serves the same lookups. Same hygiene as the
--    salary_structures_membership_effective_idx drop in 20261117140000.
--
--    This supersedes the "harmless on a tiny config table" rejection recorded
--    in plan 23-2 (artifacts/implementation-artifacts/plan-23-2-leave-type-
--    catalog-for-lop.md). That rejection priced removal as an edit to the
--    applied 20261117110000, i.e. DB/file drift; a separate migration is how to
--    drop it without that drift. That plan now carries a pointer here.
--
-- The drop is guarded because Fenzit-dev lags the schema and has no
-- public.leave_types: a dev run lands the create and skips the drop. Re-run
-- this file there once 20261117110000 lands, then re-run 20261211000003 —
-- running this file alone recreates the single-column index that file removes.
-- The create is guarded for replay only: it cannot detect a same-named index of
-- a different shape, which 20261211000003 refuses to run against, and the
-- integration probe pins the final definition.
create index if not exists idx_notifications_tenant_id
  on public.notifications (tenant_id);

drop index if exists public.leave_types_tenant_name_idx;
