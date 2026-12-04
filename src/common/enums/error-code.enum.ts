export enum ErrorCode {
  UNAUTHORIZED = 'UNAUTHORIZED',
  FORBIDDEN = 'FORBIDDEN',
  VALIDATION_ERROR = 'VALIDATION_ERROR',
  RESOURCE_NOT_FOUND = 'RESOURCE_NOT_FOUND',
  DUPLICATE_RESOURCE = 'DUPLICATE_RESOURCE',
  /** A photo report was already hidden or dismissed (409). */
  REPORT_ALREADY_RESOLVED = 'REPORT_ALREADY_RESOLVED',
  /** An account deletion request was already completed or rejected (409). */
  DELETION_REQUEST_ALREADY_RESOLVED = 'DELETION_REQUEST_ALREADY_RESOLVED',
  /** The invited person is already a member of THIS company (409). Another
   *  company's member gets DUPLICATE_RESOURCE instead. */
  ALREADY_IN_TEAM = 'ALREADY_IN_TEAM',
  /** The number belongs to Fenzit staff, who cannot join a company (400). */
  PLATFORM_STAFF_NOT_MEMBER = 'PLATFORM_STAFF_NOT_MEMBER',
  /** A role change or removal would leave a company without an active
   *  company admin (decision 27). Answers 409. */
  LAST_ADMIN = 'LAST_ADMIN',
  /** The member is the company owner (story 28-2), who can never be removed,
   *  deactivated or have their role changed through the product (409). */
  OWNER_PROTECTED = 'OWNER_PROTECTED',
  RATE_LIMIT_EXCEEDED = 'RATE_LIMIT_EXCEEDED',
  INVALID_OTP = 'INVALID_OTP',
  OTP_EXPIRED = 'OTP_EXPIRED',
  OTP_SESSION_LOCKED = 'OTP_SESSION_LOCKED',
  /** The SMS gateway rejected/failed the send (PRD FR-BE4). Answers 502 —
   *  upstream failure, retryable; the OTP session was deleted unless the
   *  outcome was a timeout (the SMS may still arrive). */
  OTP_SEND_FAILED = 'OTP_SEND_FAILED',
  JOB_NOT_MODIFIABLE = 'JOB_NOT_MODIFIABLE',
  INVALID_WORKFLOW_STEP = 'INVALID_WORKFLOW_STEP',
  INTERNAL_SERVER_ERROR = 'INTERNAL_SERVER_ERROR',
  RATE_LIMITED = 'RATE_LIMITED',
  PLACES_UPSTREAM_ERROR = 'PLACES_UPSTREAM_ERROR',
  // Reports (Epic 12)
  REPORT_RANGE_TOO_LARGE = 'REPORT_RANGE_TOO_LARGE',
  REPORT_TOO_MANY_TECHNICIANS = 'REPORT_TOO_MANY_TECHNICIANS',
  REPORT_IN_FLIGHT_LIMIT = 'REPORT_IN_FLIGHT_LIMIT',
  REPORT_TOO_LARGE = 'REPORT_TOO_LARGE',
  REPORT_GENERATION_FAILED = 'REPORT_GENERATION_FAILED',
  REPORT_PRESIGN_FAILED = 'REPORT_PRESIGN_FAILED',
  REPORT_NOT_RETRYABLE = 'REPORT_NOT_RETRYABLE',
  /** 21-1: an attendance report was requested for a tenant whose
   *  attendance module is not enabled (settings.enabled AND setup done). */
  ATTENDANCE_NOT_ENABLED = 'ATTENDANCE_NOT_ENABLED',
  // Attendance (Epic 15)
  ATTENDANCE_INVALID_TIMEZONE = 'ATTENDANCE_INVALID_TIMEZONE',
  ATTENDANCE_TENANT_NOT_FOUND = 'ATTENDANCE_TENANT_NOT_FOUND',
  ATTENDANCE_SETUP_NOT_STARTED = 'ATTENDANCE_SETUP_NOT_STARTED',
  ATTENDANCE_SETUP_ALREADY_COMPLETED = 'ATTENDANCE_SETUP_ALREADY_COMPLETED',
  ATTENDANCE_SETUP_INCOMPLETE = 'ATTENDANCE_SETUP_INCOMPLETE',
  ATTENDANCE_OFFICE_NOT_FOUND = 'ATTENDANCE_OFFICE_NOT_FOUND',
  ATTENDANCE_OFFICE_NAME_TAKEN = 'ATTENDANCE_OFFICE_NAME_TAKEN',
  ATTENDANCE_OFFICE_ARCHIVE_BLOCKED = 'ATTENDANCE_OFFICE_ARCHIVE_BLOCKED',
  ATTENDANCE_NO_WORKING_DAYS = 'ATTENDANCE_NO_WORKING_DAYS',
  ATTENDANCE_EMPLOYEE_NOT_FOUND = 'ATTENDANCE_EMPLOYEE_NOT_FOUND',
  ATTENDANCE_EMPLOYEE_NOT_ACTIVE = 'ATTENDANCE_EMPLOYEE_NOT_ACTIVE',
  ATTENDANCE_HOLIDAY_TAKEN = 'ATTENDANCE_HOLIDAY_TAKEN',
  ATTENDANCE_HOLIDAY_NOT_FOUND = 'ATTENDANCE_HOLIDAY_NOT_FOUND',
  ATTENDANCE_HOLIDAY_BULK_INVALID = 'ATTENDANCE_HOLIDAY_BULK_INVALID',
  ATTENDANCE_OFFICE_ARCHIVED = 'ATTENDANCE_OFFICE_ARCHIVED',
  ATTENDANCE_ASSIGNMENT_GAP = 'ATTENDANCE_ASSIGNMENT_GAP',
  ATTENDANCE_ASSIGNMENT_NOT_ENROLLED = 'ATTENDANCE_ASSIGNMENT_NOT_ENROLLED',
  // Check-in/out outcomes (Epic 16, AD-4 catalogue; leave_confirmation is
  // enum-only until Epic 17 builds the leave model — spec D14)
  ATTENDANCE_TOO_FAR = 'ATTENDANCE_TOO_FAR',
  ATTENDANCE_LOW_ACCURACY = 'ATTENDANCE_LOW_ACCURACY',
  ATTENDANCE_MOCK_LOCATION = 'ATTENDANCE_MOCK_LOCATION',
  ATTENDANCE_STALE_FIX = 'ATTENDANCE_STALE_FIX',
  ATTENDANCE_RATE_LIMITED = 'ATTENDANCE_RATE_LIMITED',
  ATTENDANCE_ALREADY_CHECKED_IN = 'ATTENDANCE_ALREADY_CHECKED_IN',
  ATTENDANCE_ALREADY_CHECKED_OUT = 'ATTENDANCE_ALREADY_CHECKED_OUT',
  ATTENDANCE_NOT_CHECKED_IN = 'ATTENDANCE_NOT_CHECKED_IN',
  ATTENDANCE_NOT_TRACKED = 'ATTENDANCE_NOT_TRACKED',
  ATTENDANCE_LEAVE_CONFIRMATION_REQUIRED = 'ATTENDANCE_LEAVE_CONFIRMATION_REQUIRED',
  // Leave (Epic 17)
  LEAVE_INVALID_RANGE = 'LEAVE_INVALID_RANGE',
  LEAVE_TOO_OLD = 'LEAVE_TOO_OLD',
  LEAVE_BEFORE_START_DATE = 'LEAVE_BEFORE_START_DATE',
  LEAVE_CHECKED_IN_CONFLICT = 'LEAVE_CHECKED_IN_CONFLICT',
  IMPORT_ALREADY_RUNNING = 'IMPORT_ALREADY_RUNNING',
  IMPORT_IN_PROGRESS = 'IMPORT_IN_PROGRESS',
  IMPORT_UNDO_BLOCKED = 'IMPORT_UNDO_BLOCKED',
  IMPORT_ALREADY_UNDONE = 'IMPORT_ALREADY_UNDONE',
  IDEMPOTENCY_KEY_REUSED = 'IDEMPOTENCY_KEY_REUSED',
  OFFCYCLE_LINE_CHANGED = 'OFFCYCLE_LINE_CHANGED',
  LEAVE_ALREADY_OFF = 'LEAVE_ALREADY_OFF',
  LEAVE_OVERLAP = 'LEAVE_OVERLAP',
  LEAVE_REQUEST_NOT_FOUND = 'LEAVE_REQUEST_NOT_FOUND',
  LEAVE_NOT_PENDING = 'LEAVE_NOT_PENDING',
  LEAVE_NOT_REVOKABLE = 'LEAVE_NOT_REVOKABLE',
  LEAVE_NOT_CANCELLABLE = 'LEAVE_NOT_CANCELLABLE',
  LEAVE_INVALID_TRANSITION = 'LEAVE_INVALID_TRANSITION',
  /** The caller is an active member but is not in the request's resolved
   *  approver set, and is not an admin (403, story 24-3). */
  NOT_AN_APPROVER = 'NOT_AN_APPROVER',
  /** The walk cannot resolve an approver — an ownerless company or a corrupt
   *  tree (409). Nothing is auto-approved (story 24-3). */
  APPROVER_UNRESOLVED = 'APPROVER_UNRESOLVED',
  // Day-statuses & corrections (Epic 18)
  ATTENDANCE_FUTURE_DATE = 'ATTENDANCE_FUTURE_DATE',
  ATTENDANCE_DATE_NOT_TRACKED = 'ATTENDANCE_DATE_NOT_TRACKED',
  ATTENDANCE_INVALID_RANGE = 'ATTENDANCE_INVALID_RANGE',
  // Web admin (staff inspect + account flags)
  /** A platform admin tried to change their own `platform_admin` flag (409) —
   *  a staff actor cannot demote or promote themselves here. */
  PLATFORM_ADMIN_SELF = 'PLATFORM_ADMIN_SELF',
  /** The company's subscription has ended: an owner's write is refused (402).
   *  Reads, technicians and platform admins are never blocked by it. */
  SUBSCRIPTION_EXPIRED = 'SUBSCRIPTION_EXPIRED',
  // Invite SMS resend (spec-invite-sms-download-link, story 21-2)
  /** The caller is not a company admin of this company (403). */
  NOT_COMPANY_ADMIN = 'NOT_COMPANY_ADMIN',
  /** No invited membership with that ID in the caller's company (404). Also
   *  the answer for another company's membership, so nothing is revealed. */
  INVITE_NOT_FOUND = 'INVITE_NOT_FOUND',
  /** The membership is no longer `invited` (409). */
  INVITE_NOT_PENDING = 'INVITE_NOT_PENDING',
  /** The per-phone cap of invite SMS in the rolling window was reached (429). */
  INVITE_SMS_LIMIT_REACHED = 'INVITE_SMS_LIMIT_REACHED',
  /** Job settings were set on a person who is not an employee (400). */
  NOT_AN_EMPLOYEE = 'NOT_AN_EMPLOYEE',
  /** The owner tried to approve or reject a job that already left pending (409). */
  JOB_NOT_PENDING = 'JOB_NOT_PENDING',
  /** The employment record changed between this read and write (409) — the
   *  database CHECK backstop caught a stale read; reload and retry. */
  EMPLOYMENT_RECORD_CHANGED = 'EMPLOYMENT_RECORD_CHANGED',
  /** The member is not in a state this move allows (409) — deactivating an
   *  invited/removed member, reinstating one that is not deactivated, or the
   *  row moved between this read and write. */
  MEMBERSHIP_STATE = 'MEMBERSHIP_STATE',
  /** Deactivating yourself is refused (403) — the owner cannot park their own
   *  access (mirrors the role-change and remove refusals). */
  MEMBERSHIP_SELF = 'MEMBERSHIP_SELF',
  /** The member is a company admin and admins sit at the top of the reporting
   *  tree (409): they may serve as someone's manager, never be assigned one. */
  MEMBER_IS_ADMIN = 'MEMBER_IS_ADMIN',
  /** The chosen manager is not an active, enabled member of this company (422)
   *  — an invited, deactivated or removed membership, or a disabled account. */
  MANAGER_NOT_ACTIVE = 'MANAGER_NOT_ACTIVE',
  /** The assignment would close a loop in the reporting tree (409). */
  HIERARCHY_CYCLE = 'HIERARCHY_CYCLE',
  /** The assignment would put part of the branch deeper than the 20-level cap
   *  (409) — refused, never silently truncated. */
  HIERARCHY_DEPTH = 'HIERARCHY_DEPTH',
  /** The chosen leave type vanished while this typing was in flight (409) —
   *  the foreign-key RESTRICT backstop caught the race; reload and retry. */
  LEAVE_TYPE_CHANGED = 'LEAVE_TYPE_CHANGED',
  /** A salary component is referenced by an employee salary structure and
   *  cannot be deactivated (409) — the answer names the employees. */
  SALARY_COMPONENT_IN_USE = 'SALARY_COMPONENT_IN_USE',
  /** Another component already holds the basic designation (409) — the
   *  exactly-one-basic rule (CAP-1); the message names the current basic. */
  BASIC_COMPONENT_EXISTS = 'BASIC_COMPONENT_EXISTS',
  /** Google Play could not be asked for the live Android version (502).
   *  Retryable; a roadblock save that needs the check is refused, not guessed. */
  PLAY_UPSTREAM_ERROR = 'PLAY_UPSTREAM_ERROR',
  /** The production rollout moved on since the staff page loaded (409). */
  ROLLOUT_STALE = 'ROLLOUT_STALE',
  /** The payroll month is permanently locked (409): re-running it, editing
   *  its payslips, staging off-cycle lines against it, or changing any of
   *  its attendance or leave dates is refused. A lock has no unlock in v1. */
  PAYROLL_MONTH_LOCKED = 'PAYROLL_MONTH_LOCKED',
  /** The payroll month cannot be locked yet (409) — it has never completed a
   *  run (no run at all, or only failed ones, so zero payslips exist). Run
   *  payroll first. */
  PAYROLL_MONTH_NOT_RUN = 'PAYROLL_MONTH_NOT_RUN',
  /** A run for this payroll month is queued or running (409). Locking the
   *  month is refused (it would freeze payslips the run is about to replace),
   *  and so is adding an extra payment to it (story 28-7; edit and cancel
   *  follow in 28-9). Wait for the run to finish, then try again. */
  PAYROLL_RUN_IN_PROGRESS = 'PAYROLL_RUN_IN_PROGRESS',
  /** The month is not the company's salary month (409). Either an earlier
   *  month is still open ("Lock October first"), or the month was paid
   *  outside Fenzit, before the first salary month. One month at a time
   *  (28-3). Since 28-7 the add route also refuses extra payments for any
   *  other month ("Extra payments can only be added to {Month}"); the edit
   *  and cancel gates follow in 28-9. */
  PAYROLL_NOT_SALARY_MONTH = 'PAYROLL_NOT_SALARY_MONTH',
  /** The month has not ended yet in company time (409): "You can run
   *  December from 1 January" (28-3). */
  PAYROLL_MONTH_NOT_ENDED = 'PAYROLL_MONTH_NOT_ENDED',
  /** Only the company owner can lock salary (403, story 28-4). Also used
   *  when the company has no owner, or its owner's account is disabled:
   *  nobody can lock until Fenzit support sorts it out. */
  PAYROLL_OWNER_ONLY = 'PAYROLL_OWNER_ONLY',
  /** The wage divisor was changed after the month's last run (409): run
   *  the month again, then lock (story 28-4). */
  PAYROLL_DIVISOR_CHANGED = 'PAYROLL_DIVISOR_CHANGED',
  /** The month cannot be locked while it holds a Staged extra payment (409):
   *  run it again so the payment is included, or cancel it. Raised by the
   *  lock and shown by month status as `lockBlockedReason` (story 28-11). */
  PAYROLL_EXTRAS_NOT_IN_RUN = 'PAYROLL_EXTRAS_NOT_IN_RUN',
  /** The month's latest completed run has not been approved by the owner
   *  (409): the owner approves it, then locks (story 28-19). */
  PAYROLL_RUN_NOT_APPROVED = 'PAYROLL_RUN_NOT_APPROVED',
  /** The run being approved is not the month's latest completed run (409):
   *  approve the newest one (story 28-19). */
  PAYROLL_RUN_STALE = 'PAYROLL_RUN_STALE',
  /** A recovery (negative extra payment) is bigger than the employee's pay
   *  for the month (422, story 28-8): the structure's monthly total plus
   *  the month's earnings. The add and edit messages carry the most that
   *  can be recovered; cancelling an earning that would strand recoveries
   *  (28-9) carries its own removal sentence. Unlike the rest of this block
   *  it is a valid-shape business refusal, not a 409 state conflict. */
  RECOVERY_MORE_THAN_PAY = 'RECOVERY_MORE_THAN_PAY',
  // Leave accrual (23-13)
  /** The request needs more days of this type than the derived balance
   *  holds (422); the message carries both numbers. */
  LEAVE_INSUFFICIENT_BALANCE = 'LEAVE_INSUFFICIENT_BALANCE',
  /** The leave type is a disabled catalog row or an unmatched legacy
   *  remnant: applies and re-typing onto it are refused (422). */
  LEAVE_TYPE_DISABLED = 'LEAVE_TYPE_DISABLED',
  /** The leave type is an unmatched legacy remnant (code NULL) — a
   *  read-only row whose values the owner cannot edit (409). */
  LEAVE_TYPE_NOT_CONFIGURABLE = 'LEAVE_TYPE_NOT_CONFIGURABLE',
  /** The company owner has turned this employee-app component off for the
   *  caller (403). The message names the component and says who turned it off;
   *  the app should not have offered the surface in the first place. */
  APP_MODULE_DISABLED = 'APP_MODULE_DISABLED',
  /** The email a person tried to save is already linked to another account
   *  (409). One email belongs to one person. */
  EMAIL_TAKEN = 'EMAIL_TAKEN',
  /** An uploaded image is not a PNG/JPG of 2 MB or less (422). The object has
   *  already been deleted when this is returned. */
  IMAGE_INVALID = 'IMAGE_INVALID',
  /** Another save replaced the organisation logo while this upload was in
   *  flight (409). The upload has been deleted; the console shows the logo
   *  that actually won rather than pretending this one was stored. */
  IMAGE_UPLOAD_STALE = 'IMAGE_UPLOAD_STALE',
}
