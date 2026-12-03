-- Story 28-3 (Epic 28, SPEC CAP-4 / CAP-8): one payroll settings row per
-- company.
--
-- divisor_convention: how a day's pay is worked out — one company setting
-- with no history (fixed-26 default, fixed-30, or calendar days). A change is
-- used by the next run of the unlocked salary month; locked payslips keep
-- their snapshot. Every change is audited by the API (payroll.divisor_saved).
--
-- first_salary_month: the month before the company's first run, saved by the
-- API on that first run and never moved (the API writes it with coalesce).
-- Earlier months were paid outside Fenzit and are never run. Null until the
-- first run.
--
-- An absent row reads as the defaults (fixed-26, never run). Zero new
-- functions: every read and write goes through the NestJS service with an
-- explicit tenant filter. payroll_calendar and payroll_state_rules stay until
-- story 28-6 drops them.

create table public.payroll_settings (
  tenant_id          uuid primary key references public.tenants (id) on delete cascade,
  divisor_convention text not null default 'fixed-26',
  first_salary_month text,
  updated_at         timestamptz not null default now(),
  updated_by         uuid references public.users (id) on delete set null,

  constraint payroll_settings_divisor_check
    check (divisor_convention in ('calendar', 'fixed-30', 'fixed-26')),
  constraint payroll_settings_first_month_check
    check (first_salary_month is null
           or first_salary_month ~ '^\d{4}-(0[1-9]|1[0-2])$')
);

comment on table public.payroll_settings is
  'One row per company (28-3): the wage divisor setting and the first salary month. Absent row = fixed-26, never run.';
comment on column public.payroll_settings.first_salary_month is
  'YYYY-MM. The month before the company''s first run; saved on that run and never moved. Earlier months are never run in Fenzit.';

-- Backfill (all rows are dummy data, 2026-12-03): companies with a calendar
-- row or a completed run. Divisor = the calendar row governing the current
-- month (tenant time), else fixed-26. First salary month = the earliest
-- completed run's month.
insert into public.payroll_settings (tenant_id, divisor_convention, first_salary_month)
select t.id,
       coalesce(
         (select c.divisor_convention
            from public.payroll_calendar c
           where c.tenant_id = t.id
             and c.effective_from <= date_trunc('month', now() at time zone t.timezone)::date
           order by c.effective_from desc
           limit 1),
         'fixed-26'),
       (select min(r.month)
          from public.payroll_runs r
         where r.tenant_id = t.id and r.status = 'completed')
  from public.tenants t
 where exists (select 1 from public.payroll_calendar c where c.tenant_id = t.id)
    or exists (select 1 from public.payroll_runs r
                where r.tenant_id = t.id and r.status = 'completed');

-- Deny-by-default (house pattern): RLS on with no policies, every grant
-- cleared, service_role only.
alter table public.payroll_settings enable row level security;
revoke all on public.payroll_settings from public, anon, authenticated;
grant select, insert, update, delete on public.payroll_settings to service_role;
