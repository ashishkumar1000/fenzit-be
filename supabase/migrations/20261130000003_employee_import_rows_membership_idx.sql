-- Review fix (group 2, P22): a membership delete or update checks the
-- employee_import_rows FK; without an index it scans the whole table.
create index if not exists employee_import_rows_membership_idx
  on public.employee_import_rows (membership_user_id, tenant_id)
  where membership_user_id is not null;
