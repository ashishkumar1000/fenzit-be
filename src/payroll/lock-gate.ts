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
}

export interface LockRefusal {
  code: ErrorCode;
  /** 403 for who may lock, 409 for the state of the month. */
  httpStatus: 403 | 409;
  message: string;
}

export function lockRefusal(input: LockGateInput): LockRefusal | null {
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
      'This company has no owner set — ask Fenzit support to set one before salary can be locked',
    );
  }
  const who = owner.name?.trim() || 'the company owner';
  const isOwner = owner.userId === input.callerId;
  if (!isOwner && owner.disabled) {
    return forbidden(
      `${who}'s account is disabled — ask Fenzit support to enable it or to change the owner`,
    );
  }
  if (!isOwner) return forbidden(`Only ${who} can lock salary`);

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
  return null;
}
