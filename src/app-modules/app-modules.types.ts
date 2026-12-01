/**
 * The fixed employee-app component vocabulary (SPEC-employee-app-visibility).
 *
 * The keys are the same strings in the database (public.app_modules.key, CHECK
 * constrained), on the wire (the `appModules` map) and in both clients. Adding a
 * component is a migration + a catalog seed + this union — never a free-form key.
 *
 * The defaults below mirror the catalog seed in
 * supabase/migrations/20261201000002_app_modules_catalog.sql. They exist so a
 * caller with no company (a platform admin) and an older client can resolve a
 * complete map without a database read. `create_jobs` is off because it is off
 * today; every other component is on because every employee sees it today.
 */
export const APP_MODULE_KEYS = [
  'apply_leave',
  'shift_location_policy',
  'my_month',
  'leave_history',
  'payslips',
  'your_team',
  'create_jobs',
] as const;

export type AppModuleKey = (typeof APP_MODULE_KEYS)[number];

export const APP_MODULE_DEFAULT: Readonly<Record<AppModuleKey, boolean>> = {
  apply_leave: true,
  shift_location_policy: true,
  my_month: true,
  leave_history: true,
  payslips: true,
  your_team: true,
  create_jobs: false,
};

export type AppModuleMap = Record<AppModuleKey, boolean>;

export function emptyAppModuleMap(): AppModuleMap {
  return { ...APP_MODULE_DEFAULT };
}

export function isAppModuleKey(value: string): value is AppModuleKey {
  return (APP_MODULE_KEYS as readonly string[]).includes(value);
}

/** The labels the error copy and the console use, kept beside the keys. */
export const APP_MODULE_LABEL: Readonly<Record<AppModuleKey, string>> = {
  apply_leave: 'Apply for leave',
  shift_location_policy: 'Shift and location rules',
  my_month: 'My month',
  leave_history: 'Leave history',
  payslips: 'Payslips',
  your_team: 'Your team',
  create_jobs: 'Create jobs',
};
