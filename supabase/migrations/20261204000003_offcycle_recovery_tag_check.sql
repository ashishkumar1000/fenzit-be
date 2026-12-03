-- Story 28-8: a recovery (negative amount) is never stored with the PF-bearing
-- 'wage' tag. The API already stores 'bonus' for every negative amount, but
-- the table accepted any tag with any sign, so a future writer (28-9's edit,
-- 28-10's repeat batch) could reintroduce the contradiction.
--
-- Checked live on 2026-12-04 before writing this: 0 rows have amount < 0 with
-- a tag other than 'bonus'.

alter table public.payroll_off_cycle_lines
  add constraint payroll_off_cycle_lines_recovery_tag_check
  check (amount >= 0 or tag = 'bonus');
