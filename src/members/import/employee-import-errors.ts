import { HttpException } from '@nestjs/common';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { ISSUE_MAX_CHARS, NOT_IMPORTED } from './employee-import-plan';

export const MANAGER_NOT_IMPORTED = "The manager's details were not added";
export const INTERRUPTED_ISSUE =
  'The import stopped. Please upload these employees again';

/**
 * The plain-English issue for a row that did not import. Reads the Nest
 * message for an HTTP error, the constraint name for a database error. Never
 * the database's own detail text: it can hold the PAN, bank or UAN.
 */
export function plainIssue(err: unknown): string {
  if (err instanceof HttpException) return httpIssue(err);
  const e = err as { code?: string; constraint?: string; hint?: string };
  // Hint first, then constraint name (plan 6 P8): the trigger's hint is the stable contract.
  if (e.hint === 'ATTENDANCE_ASSIGNMENT_GAP') {
    return 'Please select an office for this employee first.';
  }
  if (
    e.code === '23514' &&
    e.constraint === 'memberships_exit_not_before_join_check'
  ) {
    return "The employee's last working date cannot be before their joining date.";
  }
  if (
    e.code === '23514' &&
    e.constraint === 'memberships_exit_needs_join_check'
  ) {
    return 'Please enter the joining date before adding an exit date.';
  }
  if (e.code === '23505') {
    return e.constraint === 'memberships_tenant_employee_code_key'
      ? 'This employee ID is already being used in your company.'
      : 'These employee details match an existing record. Please check the mobile number and employee ID.';
  }
  if (e.code === '23514') {
    return "These details do not follow your company's office or date rules. Please correct them and upload again.";
  }
  return 'We could not add this employee. Please correct the details and upload again.';
}

/** Nest message (string or the validation pipe's string array); a forbidden number reads as Q-5 says. */
function httpIssue(err: HttpException): string {
  const body = err.getResponse();
  if (typeof body !== 'object' || body === null) return NOT_IMPORTED;
  const { error_code: code, message } = body as {
    error_code?: unknown;
    message?: unknown;
  };
  // invite-core's disabled-number refusal says "You do not have permission"; the admin needs Q-5's copy.
  if (code === ErrorCode.FORBIDDEN) return 'This mobile number cannot be used.';
  const text = Array.isArray(message)
    ? message.filter((m): m is string => typeof m === 'string').join(' ')
    : message;
  return typeof text === 'string' && text.length > 0
    ? text.slice(0, ISSUE_MAX_CHARS)
    : NOT_IMPORTED;
}

/** The stable error code or constraint name only, for logs. */
export function errorTag(err: unknown): string {
  const e = err as { code?: unknown; constraint?: unknown };
  return (
    [e.code, e.constraint].filter((x) => typeof x === 'string').join(':') ||
    'unknown'
  );
}
