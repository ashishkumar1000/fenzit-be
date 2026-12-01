-- Employee app availability — the catalog, the company defaults, the per-person
-- overrides and the one resolved view (SPEC-employee-app-visibility).
--
-- Plain-English contract:
--   The owner decides which employee-app components are available. A component
--   is available to a person when their own override says so; otherwise when
--   the company setting says so; otherwise when the catalog default says so.
--   `effective_app_modules_v` is the only place that resolution exists, so the
--   app, the console and every enforcement point cannot disagree.
--
--   The catalog is fixed and platform-owned: seven components, seeded here.
--   `create_jobs` defaults OFF because it is off today; every other component
--   defaults ON because every employee sees it today.
--
--   This migration ADDS only. The `can_create_jobs` backfill runs before the
--   column is retired in 20261201000003, and asserts its own coverage here.
--
--   Node: no stored procedure is introduced. The view is the read surface; the
--   writes are plain guarded SQL in one NestJS transaction (with the audit row).

-- =============================================================================
-- 0. The composite key the per-person override points at. The payroll
--    migration created it in most environments; create-if-missing keeps this
--    migration safe where it was never applied.
-- =============================================================================
create unique index if not exists memberships_id_tenant_id_key
  on public.memberships (id, tenant_id);

-- =============================================================================
-- 1. The catalog
-- =============================================================================
create table public.app_modules (
  key             text primary key,
  label           text not null,
  description     text not null,
  default_enabled boolean not null,
  sort_order      int not null,
  constraint app_modules_key_check check (key in (
    'apply_leave',
    'shift_location_policy',
    'my_month',
    'leave_history',
    'payslips',
    'your_team',
    'create_jobs'
  )),
  constraint app_modules_label_len_check check (char_length(label) between 1 and 60),
  constraint app_modules_description_len_check check (char_length(description) between 1 and 240),
  constraint app_modules_sort_order_check check (sort_order > 0),
  constraint app_modules_sort_order_key unique (sort_order)
);

alter table public.app_modules enable row level security;
revoke all on public.app_modules from public, anon, authenticated;
grant select, insert, update, delete on public.app_modules to service_role;

insert into public.app_modules (key, label, description, default_enabled, sort_order) values
  ('apply_leave', 'Apply for leave',
   'Their Apply for leave entry disappears. They can still cancel a request they already sent.', true, 1),
  ('shift_location_policy', 'Shift and location policy',
   'The policy card disappears. Check-in and late rules still apply.', true, 2),
  ('my_month', 'My month',
   'Their month calendar disappears.', true, 3),
  ('leave_history', 'Leave history',
   'Their past requests disappear.', true, 4),
  ('payslips', 'Payslips',
   'Their Payslips row disappears.', true, 5),
  ('your_team', 'Your team',
   'Their team screen disappears. Approval notifications still open the request.', true, 6),
  ('create_jobs', 'Create jobs',
   'Their Add job action disappears. They can still see jobs already assigned to them.', false, 7)
on conflict (key) do nothing;

-- =============================================================================
-- 2. The company default per component
-- =============================================================================
create table public.company_app_modules (
  tenant_id  uuid not null references public.tenants (id) on delete cascade,
  module_key text not null references public.app_modules (key) on delete restrict,
  enabled    boolean not null,
  updated_at timestamptz not null default now(),
  updated_by uuid null references public.users (id) on delete set null,
  primary key (tenant_id, module_key)
);

alter table public.company_app_modules enable row level security;
revoke all on public.company_app_modules from public, anon, authenticated;
grant select, insert, update, delete on public.company_app_modules to service_role;

-- =============================================================================
-- 3. The per-person override
--    Keyed to the membership, not the user: removal is a status flip, so the
--    row survives a removal and a reinstatement keeps the owner's intent.
-- =============================================================================
create table public.membership_app_modules (
  membership_id uuid not null,
  tenant_id     uuid not null,
  module_key    text not null references public.app_modules (key) on delete restrict,
  enabled       boolean not null,
  updated_at    timestamptz not null default now(),
  updated_by    uuid null references public.users (id) on delete set null,
  primary key (membership_id, module_key),
  constraint membership_app_modules_membership_fk
    foreign key (membership_id, tenant_id)
    references public.memberships (id, tenant_id) on delete cascade
);

alter table public.membership_app_modules enable row level security;
revoke all on public.membership_app_modules from public, anon, authenticated;
grant select, insert, update, delete on public.membership_app_modules to service_role;

-- =============================================================================
-- 4. The one resolved view
--    membership x catalog guarantees a row per component even when neither an
--    override nor a company row exists. Removed members are excluded so the
--    console's override counts cannot inflate after a removal (a status flip,
--    which never fires the cascade).
--
--    security_invoker + the revoke below keep this out of reach of anon and
--    authenticated: Supabase's default privileges grant new public objects to
--    both roles, so the revoke is load-bearing, not decoration.
-- =============================================================================
create view public.effective_app_modules_v
  with (security_invoker = true) as
select m.id            as membership_id,
       m.tenant_id,
       m.user_id,
       m.role,
       am.key          as module_key,
       coalesce(o.enabled, c.enabled, am.default_enabled) as enabled,
       o.enabled       as override_enabled,
       c.enabled       as company_enabled,
       case
         when o.updated_at is not null and c.updated_at is not null
           then greatest(o.updated_at, c.updated_at)
         else coalesce(o.updated_at, c.updated_at)
       end             as updated_at,
       case
         when o.updated_at is not null and c.updated_at is not null
           then case when o.updated_at >= c.updated_at then o.updated_by else c.updated_by end
         else coalesce(o.updated_by, c.updated_by)
       end             as updated_by
  from public.memberships m
  join public.app_modules am on true
  left join public.company_app_modules c
         on c.tenant_id = m.tenant_id and c.module_key = am.key
  left join public.membership_app_modules o
         on o.membership_id = m.id and o.module_key = am.key
 where m.status <> 'removed';

revoke all on public.effective_app_modules_v from public, anon, authenticated;
grant select on public.effective_app_modules_v to service_role;

comment on view public.effective_app_modules_v is
  'Resolved employee-app availability per membership: override, else company, else catalog default. Service role only.';

-- =============================================================================
-- 5. Create jobs: carry today's per-person truth into the new model.
--    ONLY the people it is true for get an override; everyone else keeps
--    falling through to the company value (false), so the company switch
--    remains meaningful.
-- =============================================================================
insert into public.membership_app_modules (membership_id, tenant_id, module_key, enabled, updated_by)
select m.id, m.tenant_id, 'create_jobs', true, null
  from public.memberships m
 where m.can_create_jobs is true
   and m.status <> 'removed'
on conflict (membership_id, module_key) do nothing;

insert into public.company_app_modules (tenant_id, module_key, enabled, updated_by)
select t.id, 'create_jobs', false, null
  from public.tenants t
on conflict (tenant_id, module_key) do nothing;

-- The backfill must cover every person who could create jobs before the drop.
-- Runs here because after 20261201000003 the source column is gone.
do $$
declare
  expected   int;
  backfilled int;
begin
  select count(*) into expected
    from public.memberships
   where can_create_jobs is true
     and status <> 'removed';

  select count(*) into backfilled
    from public.membership_app_modules
   where module_key = 'create_jobs'
     and enabled;

  if backfilled <> expected then
    raise exception 'create_jobs backfill mismatch: % backfilled, % expected',
      backfilled, expected;
  end if;
end $$;
