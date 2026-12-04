-- Story 28-19: the owner approves a payroll run before it can be locked.
-- The approval belongs to one run row, so a re-run (a new row) is unapproved
-- by construction. Restrict on delete, like locked_by. No functions, no
-- triggers; RLS and grants are unchanged (service_role already has the table).
alter table public.payroll_runs
  add column approved_by uuid null references public.users (id) on delete restrict,
  add column approved_at timestamptz null,
  add constraint payroll_runs_approval_pair_check
    check ((approved_by is null) = (approved_at is null));
