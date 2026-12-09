-- ESI (Employees' State Insurance) as a first-class, owner-configurable
-- statutory deduction beside PF. DDL only — zero functions/triggers/RPCs; all
-- logic is NestJS-first. Deny-by-default RLS on every new table (house idiom).
-- The IP-number shape (10 digits) is validated in the API and the web form
-- only, never by a database check, so a format change cannot block a valid
-- employee (owner decision D12).

create table public.payroll_esi_config (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id) on delete cascade,
  effective_from date not null,
  covered boolean not null,
  employee_rate numeric(7, 4) not null check (employee_rate >= 0 and employee_rate <= 100),
  employer_rate numeric(7, 4) not null check (employer_rate >= 0 and employer_rate <= 100),
  wage_ceiling numeric(18, 2) not null check (wage_ceiling > 0),
  daily_wage_exemption numeric(18, 2) not null check (daily_wage_exemption >= 0),
  wage_base text not null check (wage_base in ('gross', 'basic')),
  rounding text not null check (rounding in ('up', 'nearest', 'none')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, effective_from)
);

create table public.payroll_esi_exclusions (
  tenant_id uuid not null,
  membership_id uuid not null,
  excluded boolean not null,
  updated_at timestamptz not null default now(),
  unique (tenant_id, membership_id),
  foreign key (membership_id, tenant_id)
    references public.memberships (id, tenant_id) on delete cascade
);

alter table public.payroll_esi_config enable row level security;
alter table public.payroll_esi_exclusions enable row level security;

revoke all on public.payroll_esi_config from public, anon, authenticated;
revoke all on public.payroll_esi_exclusions from public, anon, authenticated;

grant select, insert, update, delete on public.payroll_esi_config to service_role;
grant select, insert, update, delete on public.payroll_esi_exclusions to service_role;

-- The employee's ESIC insurance (IP) number. Plain text on purpose: no shape
-- check (D12).
alter table public.memberships add column esi_number varchar(20);
comment on column public.memberships.esi_number is
  'ESIC insurance (IP) number, 10 digits by ESIC convention. Shape is validated in the API and the web form only. ESI is deducted only when this is on file.';

-- The payslip snapshot: employee + employer share, the contribution wage the
-- shares were computed on (so a locked slip never depends on later config),
-- and whether the daily-wage exemption zeroed the employee share.
alter table public.payroll_payslips
  add column esi_employee numeric(18, 2) not null default 0,
  add column esi_employer numeric(18, 2) not null default 0,
  add column esi_wages numeric(18, 2) not null default 0,
  add column esi_exempt boolean not null default false;

-- A run override may now replace the ESI employee share too.
alter table public.payroll_run_overrides
  drop constraint payroll_run_overrides_field_check,
  add constraint payroll_run_overrides_field_check
    check (field in ('pf_employee', 'esi_employee', 'tds'));
