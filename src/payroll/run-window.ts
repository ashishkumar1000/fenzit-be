/**
 * The payable-window arithmetic (SPEC §Run arithmetic) — pure, no I/O.
 *
 * The canonical fixture's asserted day-counts pin this shape:
 *  - PAYABLE days = the employment window ∩ the run month itself, capped at
 *    the divisor keeping the EARLIEST dates (C: Oct 20–31 = 12; C2: Oct 1–10
 *    = 10; base A: 31 → 26; calendar: 31; November: 30 → 26).
 *  - LOP reads the same month-only employment dates, uncapped. 28-3 removed
 *    the cut-off: a date belongs to its own month's run only (the Oct-27
 *    leave LOPs in October).
 */

export interface EmploymentDates {
  joinDate: string | null;
  exitDate: string | null;
}

/** The last day of month `YYYY-MM`, as YYYY-MM-DD. */
export function monthEnd(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** The first day of the month AFTER `YYYY-MM`. */
export function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + 1, 1)).toISOString().slice(0, 7);
}

export function prevMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - 1, 1)).toISOString().slice(0, 7);
}

/** Every date string in [from, to] inclusive, ascending. */
export function datesIn(from: string, to: string): string[] {
  const out: string[] = [];
  const end = new Date(`${to}T00:00:00Z`).getTime();
  for (
    let t = new Date(`${from}T00:00:00Z`).getTime();
    t <= end;
    t += 86400000
  ) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** The payable window for month M: the employment window ∩ the month,
 * ascending. Empty when the employee has no employment inside the month. */
export function payableWindow(
  employment: EmploymentDates,
  month: string,
): string[] {
  if (!employment.joinDate) return [];
  const monthStart = `${month}-01`;
  const start =
    employment.joinDate > monthStart ? employment.joinDate : monthStart;
  const end = employment.exitDate
    ? employment.exitDate < monthEnd(month)
      ? employment.exitDate
      : monthEnd(month)
    : monthEnd(month);
  if (start > end) return [];
  return datesIn(start, end);
}

/** The divisor cap keeps the EARLIEST dates; the discarded tail loses pay
 * only — LOP still counts every month date (28-3, fixture G). */
export function capPayable(window: string[], divisor: number): string[] {
  return window.slice(0, divisor);
}
