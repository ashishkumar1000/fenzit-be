-- Employee app availability — the catalog's copy, in simple English.
--
-- Plain-English contract:
--   The seven components keep their keys, defaults and sort order; only the
--   words the console and the employee app show change. `shift_location_policy`
--   is renamed to "Shift and location rules" so the Settings row, the profile
--   row, the override sheet title and the backend refusal (`Your company owner
--   has turned off {label}.`) all name the same thing.
--
--   A description is shown while the component may be ON, so it explains what
--   the component is, never what turning it off would remove. That is why the
--   wording here is neutral and present tense rather than written as a
--   consequence of switching the component off.
--
--   This migration UPDATEs the catalog in place: no column, no row, no default
--   and no setting is added or removed. 20261201000002 is already applied on
--   the dev databases, so the values are matched by key and the statement is
--   idempotent — running it twice changes nothing the second time.
--
--   The length guards from 20261201000002 still hold (label 1–60, description
--   1–240); every value below is inside them.

update public.app_modules as am
   set label = v.label,
       description = v.description
  from (values
    ('apply_leave', 'Apply for leave',
     'Apply for leave and see your requests.'),
    ('shift_location_policy', 'Shift and location rules',
     'The shift and location rules card, also shown in the leave form.'),
    ('my_month', 'My month',
     'The monthly attendance calendar with your history and summary.'),
    ('leave_history', 'Leave history',
     'Past leave requests in the Attendance tab.'),
    ('payslips', 'Payslips',
     'View and download payslips.'),
    ('your_team', 'Your team',
     'The team page for managers, with the people they look after.'),
    ('create_jobs', 'Create jobs',
     'Create jobs from the phone.')
  ) as v(key, label, description)
 where am.key = v.key
   and (am.label is distinct from v.label
        or am.description is distinct from v.description);
