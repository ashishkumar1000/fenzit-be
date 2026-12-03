-- Story 28-10: a repeated extra payment is one line per month; the lines of
-- one repeat share a group id so "Cancel remaining months" can find them.
-- The group id is only a shared label (no group table, no foreign key).
-- The live table is tiny, so adding a nullable column is instant.

alter table public.payroll_off_cycle_lines
  add column repeat_group_id uuid null;

create index payroll_off_cycle_lines_repeat_group_idx
  on public.payroll_off_cycle_lines (tenant_id, repeat_group_id)
  where repeat_group_id is not null;
