-- Owner copy change (2026-12-11): the locked-month receipt now reads the
-- plain-language version. This supersedes the month-named statement of story
-- 28-4 (D5) and the "add it as an extra payment in the next salary month"
-- remedy recorded there. The receipt text is stored on the lock row when the
-- month locks, so every month already locked keeps the old wording unless it
-- is rewritten here. Only the three sentences change; locked_at, locked_by and
-- the (always empty) staged list stay exactly as they were. No functions, no
-- triggers, no RLS or grant changes.
update public.payroll_month_locks
set confirmation = confirmation || jsonb_build_object(
  'statement',
  'You cannot make any changes to salary, deductions or attendance for this month.',
  'permanence',
  'Once the month is locked, it cannot be opened again. You cannot run the salary again or change any payslip.',
  'remedy',
  'If anything is missed, you can add it to the next month''s salary. It will be paid along with the next month''s salary.'
)
where confirmation is not null;
