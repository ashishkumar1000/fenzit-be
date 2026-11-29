-- Story 2 (employee bulk import): import batches and per-row outcomes.
-- Applied 2026-11-29 (owner approved the shape at the spec checkpoint).
-- Deny-by-default RLS, no policies; only the service admin client / pg pool touches these.

create table public.employee_import_batches (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references public.tenants(id) on delete cascade,
  created_by      uuid not null references public.users(id) on delete restrict,
  file_name       text not null check (char_length(file_name) <= 255),
  invite_mode     text not null check (invite_mode in ('now', 'later')),
  status          text not null
                  check (status in ('running', 'done', 'interrupted', 'undone')),
  total_rows      int  not null default 0 check (total_rows >= 0),
  created_count   int  not null default 0 check (created_count >= 0),
  failed_count    int  not null default 0 check (failed_count >= 0),
  skipped_count   int  not null default 0 check (skipped_count >= 0),
  idempotency_key uuid not null,
  heartbeat_at    timestamptz not null default now(),
  created_at      timestamptz not null default now(),
  finished_at     timestamptz null,
  undone_at       timestamptz null,
  undone_by       uuid null references public.users(id) on delete restrict,
  constraint employee_import_batches_id_tenant_id_key unique (id, tenant_id),
  constraint employee_import_batches_idempotency_key unique (tenant_id, idempotency_key),
  constraint employee_import_batches_counts_check
    check (created_count + failed_count + skipped_count <= total_rows),
  constraint employee_import_batches_finished_check
    check (status not in ('done', 'interrupted', 'undone') or finished_at is not null),
  constraint employee_import_batches_undone_check
    check ((status = 'undone') = (undone_at is not null and undone_by is not null))
);

create index employee_import_batches_history_idx
  on public.employee_import_batches (tenant_id, created_at desc);
create index employee_import_batches_heartbeat_idx
  on public.employee_import_batches (heartbeat_at) where status = 'running';
create unique index employee_import_batches_one_running_idx
  on public.employee_import_batches (tenant_id) where status = 'running';

create table public.employee_import_rows (
  id                  uuid primary key default gen_random_uuid(),
  batch_id            uuid not null,
  tenant_id           uuid not null,
  row_number          int  not null check (row_number > 0),
  status              text not null check (status in ('pending', 'created', 'failed', 'skipped')),
  membership_user_id  uuid null,
  was_reactivated     boolean not null default false,
  employee_name       text null,
  issue               text null check (char_length(issue) <= 500),
  sms_status          text null check (sms_status in
                        ('pending', 'sent', 'failed', 'not_configured',
                         'refused_cap', 'skipped_active', 'not_sent')),
  constraint employee_import_rows_batch_tenant_fk
    foreign key (batch_id, tenant_id)
    references public.employee_import_batches (id, tenant_id) on delete cascade,
  constraint employee_import_rows_membership_fk
    foreign key (membership_user_id, tenant_id)
    references public.memberships (user_id, tenant_id) on delete restrict,
  constraint employee_import_rows_batch_row_key unique (batch_id, row_number),
  constraint employee_import_rows_created_has_member_check
    check (status <> 'created' or membership_user_id is not null)
);

create index employee_import_rows_batch_status_idx
  on public.employee_import_rows (batch_id, status);

alter table public.employee_import_batches enable row level security;
alter table public.employee_import_rows enable row level security;
revoke all on public.employee_import_batches from anon, authenticated;
revoke all on public.employee_import_rows from anon, authenticated;
