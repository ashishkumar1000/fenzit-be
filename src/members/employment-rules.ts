/**
 * Field rules for employment data. One source: the profile-edit DTO and the
 * bulk employee import both read these, and the DB CHECKs mirror the shapes.
 */
export const UAN_SHAPE = /^\d{12}$/;
/** ESIC insurance (IP) number — API and web form only, never a DB check (D12). */
export const ESI_NUMBER_SHAPE = /^\d{10}$/;
export const BANK_ACCOUNT_SHAPE = /^\d{9,18}$/;
export const PAN_SHAPE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const IFSC_SHAPE = /^[A-Z]{4}[A-Z0-9]{7}$/;
export const MIN_AGE_YEARS = 14;

/**
 * Max lengths for the free-text personal fields. One source for the owner's
 * employment dialog, the self-service profile DTO and the generated contract.
 */
export const EMPLOYMENT_FIELD_MAX = {
  fatherName: 100,
  motherName: 100,
  spouseName: 100,
  designation: 100,
  department: 100,
} as const;

const isLeapYear = (year: number) =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/**
 * True when the date of birth gives an age of at least MIN_AGE_YEARS on
 * todayIso (both YYYY-MM-DD). A future date of birth is never old enough.
 * A 29 Feb birth turns 14 on 1 Mar in a non-leap year (the stricter reading).
 */
export function isOldEnough(dobIso: string, todayIso: string): boolean {
  // Checked first: a 5-digit year+14 would sort before today as text.
  if (dobIso > todayIso) return false;
  const year = Number(dobIso.slice(0, 4)) + MIN_AGE_YEARS;
  let monthDay = dobIso.slice(5);
  if (monthDay === '02-29' && !isLeapYear(year)) monthDay = '03-01';
  return todayIso >= `${year}-${monthDay}`;
}
