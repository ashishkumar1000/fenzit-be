-- Story 28-4: the payslip's date of issue is the day the owner locked the
-- month, company-local (SR7, review D3). The lock transaction saves it on
-- every payslip row of the month, so the PDF renders it from the snapshot.
-- Null until the month is locked (the pre-lock preview prints "Not issued
-- yet"). Existing locked rows are not backfilled: the data is dummy.

alter table public.payroll_payslips
  add column issued_on date;

comment on column public.payroll_payslips.issued_on is
  'Date of issue (story 28-4): the company-local date the owner locked the month, written by the lock transaction. Null until the month is locked.';
