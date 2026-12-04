/**
 * The one rule book for locking a month (story 28-4, SR5, SR10). Pure: it
 * takes facts and returns the first refusal, or null when the month can be
 * locked. The lock service feeds it facts read inside its transaction; the
 * month-status read feeds it facts read outside, so `canLock` and the real
 * refusal always agree. Every sentence a user sees about locking lives here.
 */
import { ErrorCode } from '../common/enums/error-code.enum';
import { monthLabel, monthName } from '../common/month-label';
import type { DivisorConvention } from './dto/payroll-settings.dto';
import { nextMonth } from './run-window';

export interface OwnerInfo {
  userId: string;
  name: string | null;
  disabled: boolean;
}

export interface LockGateInput {
  month: string;
  /** Company-local today, YYYY-MM-DD (PayrollClock). */
  today: string;
  firstSalaryMonth: string | null;
  salaryMonth: string;
  /** The person asking. */
  callerId: string;
  /** The company's owner, or null when it has none. */
  owner: OwnerInfo | null;
  locked: boolean;
  /** A run for this month is queued or running. */
  runInFlight: boolean;
  /** The month has a completed run. */
  hasCompletedRun: boolean;
  /** The divisor of the month's latest completed run; null when unknown. */
  lastRunDivisor: DivisorConvention | null;
  /** The company's divisor setting now. */
  divisor: DivisorConvention;
  /** Staged extra payments in this month (28-11). */
  stagedExtras: number;
  /** The month's latest completed run carries the owner's approval (28-19). */
  latestRunApproved: boolean;
}

export interface LockRefusal {
  code: ErrorCode;
  /** 403 for who may lock, 409 for the state of the month. */
  httpStatus: 403 | 409;
  message: string;
}

/**
 * Why the owner cannot lock the month yet, or null. The approval is the last
 * check, so every sentence shipped before 28-19 is unchanged (28-19).
 */
export function lockRefusal(input: LockGateInput): LockRefusal | null {
  return (
    gate(input, 'lock') ??
    (input.latestRunApproved
      ? null
      : {
          code: ErrorCode.PAYROLL_RUN_NOT_APPROVED,
          httpStatus: 409,
          message: `Approve the ${monthName(input.month)} run first, then lock`,
        })
  );
}

/**
 * Why the run cannot be approved yet, or null: every lock check except the
 * approval itself, so `canApprove` and the real refusal agree (28-19).
 */
export function approveRefusal(input: LockGateInput): LockRefusal | null {
  return gate(input, 'approve');
}

function gate(
  input: LockGateInput,
  verb: 'lock' | 'approve',
): LockRefusal | null {
  const { month, owner } = input;
  const forbidden = (message: string): LockRefusal => ({
    code: ErrorCode.PAYROLL_OWNER_ONLY,
    httpStatus: 403,
    message,
  });
  const conflict = (code: ErrorCode, message: string): LockRefusal => ({
    code,
    httpStatus: 409,
    message,
  });

  if (owner === null) {
    return forbidden(
      `This company has no owner set — ask Fenzit support to set one before salary can be ${verb === 'lock' ? 'locked' : 'approved'}`,
    );
  }
  const who = owner.name?.trim() || 'the company owner';
  const isOwner = owner.userId === input.callerId;
  if (!isOwner && owner.disabled) {
    return forbidden(
      `${who}'s account is disabled — ask Fenzit support to enable it or to change the owner`,
    );
  }
  if (!isOwner) return forbidden(`Only ${who} can ${verb} salary`);

  if (input.locked) {
    return conflict(
      ErrorCode.PAYROLL_MONTH_LOCKED,
      `${monthLabel(month)} is already locked — a lock is permanent and cannot be undone`,
    );
  }
  // An unlocked month below the salary month can only be one before the
  // first salary month (28-3 D4).
  if (month < input.salaryMonth) {
    return conflict(
      ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      `${monthLabel(month)} was paid outside Fenzit — your first salary month is ${monthLabel(input.firstSalaryMonth ?? input.salaryMonth)}`,
    );
  }
  // The "from 1 X" copy is for the month right after the salary month; a
  // month further ahead is simply not the salary month.
  if (month > nextMonth(input.salaryMonth)) {
    return conflict(
      ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      `Lock ${monthName(input.salaryMonth)} first`,
    );
  }
  const following = nextMonth(month);
  if (input.today < `${following}-01`) {
    return conflict(
      ErrorCode.PAYROLL_MONTH_NOT_ENDED,
      `You can lock ${monthName(month)} from 1 ${monthName(following)}`,
    );
  }
  if (month > input.salaryMonth) {
    return conflict(
      ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      `Lock ${monthName(input.salaryMonth)} first`,
    );
  }
  if (input.runInFlight) {
    return conflict(
      ErrorCode.PAYROLL_RUN_IN_PROGRESS,
      `The ${monthLabel(month)} run is still in progress — wait for it to finish, then lock; if it seems stuck, re-running the month reclaims it`,
    );
  }
  if (!input.hasCompletedRun) {
    return conflict(
      ErrorCode.PAYROLL_MONTH_NOT_RUN,
      `${monthLabel(month)} has no completed payroll run yet — run payroll first, then lock`,
    );
  }
  if (input.lastRunDivisor !== input.divisor) {
    return conflict(
      ErrorCode.PAYROLL_DIVISOR_CHANGED,
      `The wage divisor was changed after the last ${monthName(month)} run — run ${monthName(month)} again, then lock`,
    );
  }
  if (input.stagedExtras > 0) {
    return conflict(
      ErrorCode.PAYROLL_EXTRAS_NOT_IN_RUN,
      extrasNotInRunMessage(month, input.stagedExtras),
    );
  }
  return null;
}

/** One sentence for a month that still owes staged extra payments (28-11). */
export function extrasNotInRunMessage(month: string, count: number): string {
  const label = monthLabel(month);
  if (count === 1) {
    return `1 extra payment for ${label} is not in the last run — run again, or cancel it if the Employee has left`;
  }
  return `${count} extra payments for ${label} are not in the last run — run again, or cancel any for Employees who have left`;
}
