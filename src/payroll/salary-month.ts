/**
 * The salary month (28-3, SPEC CAP-8) — pure, no I/O.
 *
 * One month at a time: the salary month is the oldest month that is not
 * locked, counting from the company's first salary month. A company that has
 * never run salary has no first salary month yet; its salary month is the
 * month before today's, and its first run saves it. Only the salary month can
 * be run, and only once it has ended (company time).
 */
import { ErrorCode } from '../common/enums/error-code.enum';
import { monthLabel, monthName } from '../common/month-label';
import type { ReminderPhase } from './dto/payroll-settings.dto';
import { nextMonth, prevMonth } from './run-window';

export function salaryMonthOf(
  firstSalaryMonth: string | null,
  lockedMonths: ReadonlySet<string>,
  today: string,
): string {
  if (firstSalaryMonth === null) return prevMonth(today.slice(0, 7));
  let month = firstSalaryMonth;
  while (lockedMonths.has(month)) month = nextMonth(month);
  return month;
}

export interface RunRefusal {
  code: ErrorCode;
  message: string;
}

/** The run refusal for a locked month (409 PAYROLL_MONTH_LOCKED). */
export function lockedRunMessage(month: string): string {
  return `${monthLabel(month)} is locked — its payslips are final and cannot be re-run`;
}

/**
 * Why `month` cannot be run today, or null when it can. The caller checks
 * the lock first (its own 409 code). Below the salary month, an unlocked
 * month can only be one before the first salary month.
 */
export function runRefusal(
  month: string,
  firstSalaryMonth: string | null,
  salaryMonth: string,
  today: string,
): RunRefusal | null {
  if (month < salaryMonth) {
    return {
      code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      message: `${monthLabel(month)} was paid outside Fenzit — your first salary month is ${monthLabel(firstSalaryMonth ?? salaryMonth)}`,
    };
  }
  // "You can run X from 1 Y" is the friendly copy for the month right after
  // the salary month; a month further ahead is simply not the salary month.
  if (month > nextMonth(salaryMonth)) {
    return {
      code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      message: `Lock ${monthName(salaryMonth)} first`,
    };
  }
  const following = nextMonth(month);
  if (today < `${following}-01`) {
    return {
      code: ErrorCode.PAYROLL_MONTH_NOT_ENDED,
      message: `You can run ${monthName(month)} from 1 ${monthName(following)}`,
    };
  }
  if (month > salaryMonth) {
    return {
      code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      message: `Lock ${monthName(salaryMonth)} first`,
    };
  }
  return null;
}

/**
 * The salary month reminder (D4): null before the month has ended; overdue
 * from the 8th of the following month on; otherwise awaitingLock once the
 * month has a completed run, else due.
 */
export function reminderPhase(
  salaryMonth: string,
  today: string,
  hasCompletedRun: boolean,
): ReminderPhase | null {
  const following = nextMonth(salaryMonth);
  if (today < `${following}-01`) return null;
  if (today > `${following}-07`) return 'overdue';
  return hasCompletedRun ? 'awaitingLock' : 'due';
}
