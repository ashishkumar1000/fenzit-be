-- Dev-client SMS skip (spec-dev-client-sms-skip, 2026-12-02): a debug app build
-- or the local Vite dev server sends `X-Client-Channel: dev`, and the backend
-- skips the provider while OTP_DEV_ECHO is on. The skip needs its own label on
-- both status columns, so widen the two checks by name.
--
-- DEPLOY ORDER: apply this BEFORE the backend deploy. The invite audit insert
-- and the import status write both swallow their own errors, so an early code
-- deploy would skip the SMS correctly but lose the invite audit row and leave
-- the import row at 'pending' ("Waiting to send" on web) against the old checks.
--
-- `employee_import_rows` exists on Fenzit-Be but not on Fenzit-dev, so its
-- constraint is widened inside a guard: an unguarded ALTER would abort the
-- whole file on the project that lacks the table.
--
-- KEEP IN STEP: these lists mirror `InviteSmsStatus` in
-- src/auth/invite-sms/invite-sms.service.ts. The audit insert swallows its own
-- errors, so a value added to the union but not here fails silently.
--
-- FENZIT-DEV FOLLOW-UP: that project gets `employee_import_rows` from
-- 20261130000002 later, which recreates the OLD narrow check. Re-run this file
-- there after that migration (the `if exists` guards make a re-run safe), or
-- the import path cannot store `skipped_dev_client` on that project.

alter table public.invite_sms_audit
  drop constraint if exists invite_sms_audit_outcome_check;

alter table public.invite_sms_audit
  add constraint invite_sms_audit_outcome_check
  check (
    outcome in ('sent', 'failed', 'refused_cap', 'not_configured',
                'skipped_active', 'skipped_dev_client')
  );

do $$
begin
  if to_regclass('public.employee_import_rows') is not null then
    alter table public.employee_import_rows
      drop constraint if exists employee_import_rows_sms_status_check;

    alter table public.employee_import_rows
      add constraint employee_import_rows_sms_status_check
      check (
        sms_status in ('pending', 'sent', 'failed', 'not_configured',
                       'refused_cap', 'skipped_active', 'not_sent',
                       'skipped_dev_client')
      );
  end if;
end $$;
