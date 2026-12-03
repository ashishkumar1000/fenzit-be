import { ErrorCode } from '../common/enums/error-code.enum';
import { reminderPhase, runRefusal, salaryMonthOf } from './salary-month';

/**
 * Story 28-3 — the pure salary-month rules (SPEC CAP-8). Every boundary is
 * pinned here: the gate copy is user-facing, so these tests assert the
 * requirement's words, not an implementation detail.
 */
describe('salaryMonthOf — one month at a time', () => {
  it('a company that has never run answers the month before today', () => {
    expect(salaryMonthOf(null, new Set(), '2026-12-03')).toBe('2026-11');
    expect(salaryMonthOf(null, new Set(), '2026-01-31')).toBe('2025-12');
  });

  it('starts at the first salary month while it is unlocked', () => {
    expect(salaryMonthOf('2026-09', new Set(), '2026-12-03')).toBe('2026-09');
  });

  it('steps past a run of locked months', () => {
    expect(
      salaryMonthOf(
        '2026-09',
        new Set(['2026-09', '2026-10', '2026-11']),
        '2026-12-03',
      ),
    ).toBe('2026-12');
  });

  it('stops at the first gap in the locks', () => {
    expect(
      salaryMonthOf('2026-09', new Set(['2026-09', '2026-11']), '2026-12-03'),
    ).toBe('2026-10');
  });

  it('rolls over a year boundary', () => {
    expect(salaryMonthOf('2026-12', new Set(['2026-12']), '2027-01-05')).toBe(
      '2027-01',
    );
  });
});

describe('runRefusal — the run gate', () => {
  const base = {
    firstSalaryMonth: '2026-09' as string | null,
    salaryMonth: '2026-11',
    today: '2026-12-03',
  };

  it('accepts the salary month once it has ended', () => {
    expect(
      runRefusal(
        '2026-11',
        base.firstSalaryMonth,
        base.salaryMonth,
        base.today,
      ),
    ).toBeNull();
  });

  it('refuses a month before the first salary month, naming the first', () => {
    expect(
      runRefusal(
        '2026-08',
        base.firstSalaryMonth,
        base.salaryMonth,
        base.today,
      ),
    ).toEqual({
      code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      message:
        'August 2026 was paid outside Fenzit — your first salary month is September 2026',
    });
  });

  it('refuses a later month that has ended, naming the open month', () => {
    // December 2026 has ended, but October is still open.
    expect(runRefusal('2026-11', '2026-09', '2026-10', '2026-12-03')).toEqual({
      code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      message: 'Lock October first',
    });
  });

  it('a future month says when it opens (month name only, as the AC words it)', () => {
    expect(runRefusal('2026-12', '2026-09', '2026-12', '2026-12-03')).toEqual({
      code: ErrorCode.PAYROLL_MONTH_NOT_ENDED,
      message: 'You can run December from 1 January',
    });
  });

  it('the month ends on its last day: the last day is refused, the 1st of the next month is accepted', () => {
    expect(
      runRefusal('2026-11', '2026-09', '2026-11', '2026-11-30')?.code,
    ).toBe(ErrorCode.PAYROLL_MONTH_NOT_ENDED);
    expect(
      runRefusal('2026-11', '2026-09', '2026-11', '2026-12-01'),
    ).toBeNull();
  });

  it('a month two or more ahead names the open month, never a from-date', () => {
    // February 2027 is two months past a November salary month: on 1 March a
    // "from 1 March" sentence would be contradicted by the very next day.
    expect(runRefusal('2027-02', '2026-09', '2026-11', '2027-03-01')).toEqual({
      code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      message: 'Lock November first',
    });
  });

  it('December rolls into January of the next year', () => {
    expect(
      runRefusal('2026-12', '2026-09', '2026-12', '2026-12-31'),
    ).toMatchObject({ message: 'You can run December from 1 January' });
    expect(
      runRefusal('2026-12', '2026-09', '2026-12', '2027-01-01'),
    ).toBeNull();
  });

  it('order: an earlier month is refused before the not-ended check', () => {
    // A month before the salary month is old history, not a future month.
    expect(
      runRefusal('2026-07', '2026-09', '2026-11', '2026-08-01')?.message,
    ).toContain('was paid outside Fenzit');
  });
});

describe('reminderPhase — the salary-month reminder (SR8)', () => {
  it('is null until the salary month has ended', () => {
    expect(reminderPhase('2026-11', '2026-11-30', false)).toBeNull();
    expect(reminderPhase('2026-11', '2026-11-01', false)).toBeNull();
  });

  it('1st to 7th: due before the run, awaitingLock after it', () => {
    expect(reminderPhase('2026-11', '2026-12-01', false)).toBe('due');
    expect(reminderPhase('2026-11', '2026-12-07', false)).toBe('due');
    expect(reminderPhase('2026-11', '2026-12-01', true)).toBe('awaitingLock');
    expect(reminderPhase('2026-11', '2026-12-07', true)).toBe('awaitingLock');
  });

  it('from the 8th, not locked is overdue — run or not', () => {
    expect(reminderPhase('2026-11', '2026-12-08', true)).toBe('overdue');
    expect(reminderPhase('2026-11', '2026-12-08', false)).toBe('overdue');
    expect(reminderPhase('2026-11', '2027-02-20', false)).toBe('overdue');
  });

  it('rolls over the year boundary', () => {
    expect(reminderPhase('2026-12', '2027-01-03', false)).toBe('due');
    expect(reminderPhase('2026-12', '2027-01-08', false)).toBe('overdue');
  });
});
