-- Story 28-6: drop the old salary calendar and the state-rules flag (SR9,
-- SNR3 step 3).
--
-- ORDER MATTERS: the backend that stopped reading these tables has been
-- deployed since 28-3 and the console stopped calling the four legacy routes
-- in 28-5, so the code can run without them. This migration is the last step.
--
-- Why it is safe: payroll_settings has been the single truth for the wage
-- divisor since 28-3, which backfilled it from the calendar row governing the
-- then-current month. Any other calendar rows are pre-28-3 revisions that
-- nothing has read since, and their cut-off and pay-date values are dropped
-- with them (those payslip fields already read as null). payroll_state_rules
-- had 0 rows. All data is dummy, so there is no copy.
--
-- Note the limit of `no cascade`: Postgres refuses to drop a table that a
-- foreign key, view, default or trigger still depends on, but it does NOT
-- inspect plpgsql function bodies. Before writing this, the build checked
-- pg_proc for either table name and found no function using them.
--
-- No cascade, on purpose: if anything still depends on these tables, this
-- migration fails instead of silently taking it along. Old audit rows
-- (payroll.calendar_saved, payroll.state_rules_updated) live in audit_log
-- and are not touched. The real-DB journey test that still queries both
-- tables and calls the old routes is rewritten by story 28-18.
--
-- Rollback: re-running 20261117200000_payroll_calendar_and_state_rules.sql
-- recreates the empty structure; no data is worth keeping (dummy).

drop table if exists public.payroll_state_rules;
drop table if exists public.payroll_calendar;

-- Guard: a half-applied or wrongly-targeted run must fail loudly, not
-- "succeed" while a table survives.
do $$
begin
  if exists (
    select 1
      from information_schema.tables
     where table_schema = 'public'
       and table_name in ('payroll_calendar', 'payroll_state_rules')
  ) then
    raise exception 'payroll_calendar or payroll_state_rules still exists';
  end if;
end $$;
