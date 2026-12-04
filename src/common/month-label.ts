/**
 * Plain month names for user-facing copy ("November", "November 2026").
 * Static English names, so the copy never depends on the server locale.
 * In common/ because payroll and the attendance date gate both use it.
 */
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** "November" for "2026-11". */
export function monthName(month: string): string {
  return MONTH_NAMES[Number(month.slice(5, 7)) - 1];
}

/** "November 2026" for "2026-11". */
export function monthLabel(month: string): string {
  return `${monthName(month)} ${month.slice(0, 4)}`;
}

/** "30 Sep 2026" for "2026-09-30" — the day label payroll copy uses. */
export function dayLabel(date: string): string {
  return `${Number(date.slice(8, 10))} ${monthName(date.slice(0, 7)).slice(0, 3)} ${date.slice(0, 4)}`;
}
