-- Replaces the single-column notifications (tenant_id) index from
-- 20261211000002 with a composite that serves both the tenant-wide deletes and
-- the inbox read.
--
-- Read path (src/notifications/notifications.service.ts). The first page is
--   tenant_id = $1 and user_id = $2 order by created_at desc, id desc limit n
-- and plans as an ordered Index Scan on this index with no Sort node. Cursor
-- pages add `created_at < $c or (created_at = $c and id < $i)`; that OR form
-- cannot become a single index range scan, so the planner either walks the
-- index in order with the OR applied as a Filter (no Sort) or — when
-- statistics under-estimate the user's row count — switches to BitmapOr +
-- Sort over that user's rows. Both were measured on Fenzit-Be. The predicate
-- form that always yields the range scan is the row comparison
-- `(created_at, id) < ($c, $i)`; supabase-js cannot express it, so adopting it
-- is a backend change ledgered to the notifications pagination owner rather
-- than something this file can do.
--
-- Write paths: tenant_id leads, so the tenant-only deletes from
-- 20261211000002 keep an index scan on the leading column. The composite also
-- serves the unread count (tenant_id AND user_id AND read_at is null).
-- idx_notifications_user_created_at stays for the user-only consumers — the
-- purge's person-mode delete and the users FK probe — which a tenant-leading
-- index cannot serve.
--
-- The plain index from 20261211000002 is dropped because the composite covers
-- every tenant-first lookup through its leading column.
--
-- Fenzit-dev: re-run 20261211000002 first (its leave_types drop is skipped
-- there until 20261117110000 lands), then this file. Running only 0002 after
-- this one recreates the single-column index that this file removes.
--
-- The block below is a coarse pre-check, not a proof: `create index if not
-- exists` is name-based, and the block compares only a substring of the column
-- list. It does not inspect the table, a WHERE predicate, INCLUDE columns,
-- uniqueness or indisvalid, so a partial or invalid same-named index passes it
-- while the create skips. It also runs before the create, so a raised
-- exception leaves the old single-column index in place. What pins the result
-- is probe 35 in test/integration/attendance-leave.integration.spec.ts.
do $$
declare def text;
begin
  select indexdef into def
    from pg_indexes
   where schemaname = 'public'
     and indexname = 'idx_notifications_tenant_user_created';

  if def is not null
     and def not ilike '%(tenant_id, user_id, created_at DESC, id DESC)%' then
    raise exception
      'idx_notifications_tenant_user_created exists with a different definition: %',
      def;
  end if;
end
$$;

create index if not exists idx_notifications_tenant_user_created
  on public.notifications (tenant_id, user_id, created_at desc, id desc);

drop index if exists public.idx_notifications_tenant_id;
