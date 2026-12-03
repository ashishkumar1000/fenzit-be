-- 28-12: what a payslip recovered from extra payments and what it carries.
alter table public.payroll_payslips
  add column if not exists extras_note jsonb not null default '{}'::jsonb;

comment on column public.payroll_payslips.extras_note is
  '{recoveredThisMonth, carriedToNextRun} money text, set only when the Employee has an extra-payment recovery or a carry this month; {} otherwise (28-12).';
