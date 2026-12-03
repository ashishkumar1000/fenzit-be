-- Story 28-7: one extra payment per employee, month and reason, whatever the
-- letter case ("Diwali Bonus" and "diwali bonus" are the same reason).
-- Held by the database so every writer is covered, not just the add route.
-- The old key was UNIQUE (tenant_id, membership_id, month, label); its live
-- name, read from pg_constraint on 2026-12-03, is
-- payroll_off_cycle_lines_tenant_id_membership_id_month_label_key.
-- Labels are already stored trimmed (payroll_off_cycle_lines_label_trimmed_check),
-- so lower(label) is enough. The live table had 0 rows and 0 duplicate groups
-- when this was written. The new key is created BEFORE the old one is dropped,
-- in one transaction, so there is never a moment without a key.
-- repeat_group_id is NOT added here: story 28-10 adds it with its first use.

create unique index payroll_off_cycle_lines_business_key
  on public.payroll_off_cycle_lines (tenant_id, membership_id, month, lower(label));

alter table public.payroll_off_cycle_lines
  drop constraint payroll_off_cycle_lines_tenant_id_membership_id_month_label_key;
