import { HttpException } from '@nestjs/common';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { ISSUE_MAX_CHARS, NOT_IMPORTED } from './employee-import-plan';

export const MANAGER_NOT_IMPORTED = "Manager's row was not imported";
export const INTERRUPTED_ISSUE = 'Import stopped — upload these rows again';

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
    return 'Assign this person to an office first.';
  }
  if (
    e.code === '23514' &&
    e.constraint === 'memberships_exit_not_before_join_check'
  ) {
    return 'The exit date cannot be before the joining date.';
  }
  if (
    e.code === '23514' &&
    e.constraint === 'memberships_exit_needs_join_check'
  ) {
    return 'An exit date needs a joining date.';
  }
  if (e.code === '23505') {
    return e.constraint === 'memberships_tenant_employee_code_key'
      ? 'This employee code is already used in your company.'
      : 'This row clashes with an existing record. Check the mobile number and code.';
  }
  if (e.code === '23514') {
    return 'This row breaks a company rule for its office or dates. Check the row and upload it again.';
  }
  return 'This row could not be imported. Upload it again.';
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
  if (code === ErrorCode.FORBIDDEN) return 'This number cannot be added.';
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
