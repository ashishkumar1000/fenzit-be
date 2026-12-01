-- Retires the pre-visibility create-jobs switch. The employee-app module
-- `create_jobs` is the single truth since SPEC-employee-app-visibility; this
-- drops the old column and the stored procedure that wrote it, so no second
-- source of truth survives.
--
-- ORDER MATTERS: deploy the rewired backend BEFORE this migration runs. The
-- catalog migration (20261201000002) backfills membership_app_modules from
-- this column, and after this migration nothing reads or writes it.
--
-- Plain-English contract:
--   `memberships.can_create_jobs` is gone.
--   `public.set_member_job_settings(...)` is gone.
--   The owner's job-settings save is a plain transaction in MembersService,
--   writing membership_app_modules + job_approval_required + the audit row.

drop function if exists public.set_member_job_settings(
  uuid, uuid, uuid, boolean, boolean
);

alter table public.memberships
  drop column if exists can_create_jobs;

-- Guard: the retired column must not survive the drop.
do $$
begin
  if exists (
    select 1
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'memberships'
       and column_name = 'can_create_jobs'
  ) then
    raise exception 'memberships.can_create_jobs still exists';
  end if;
end $$;
