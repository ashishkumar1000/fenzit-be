/**
 * Pure per-cell rules for the employee import (spec: scenarios §6). No DB
 * access here: the validator adds the company-specific checks. Each function
 * returns the cleaned value, or a plain-English problem.
 */
import { isOldEnough } from '../employment-rules';
import { Role, type MembershipRole } from '../../common/enums/role.enum';
import { ROLE_OPTIONS, type ImportColumn } from './employee-import.columns';

export type FieldKey = ImportColumn['key'];

export const MAX_SKILLS_PER_ROW = 20;
export const MAX_FUTURE_JOIN_DAYS = 366;

/** Mobile: India only, 10 digits starting 6 to 9 (scenarios §6). */
export const MOBILE_SHAPE = /^[6-9]\d{9}$/;

/**
 * Cleans a mobile cell: spaces, `-`, `(`, `)` go; a leading `+91`, a `91`
 * prefix on a 12-digit value, or a `0` prefix comes off. Returns the 10-digit
 * number, or null when the cleaned value is not a valid Indian mobile.
 * Exponent text (9.87654E+09) is null: its digits were lost in Excel.
 */
export function cleanMobile(raw: string): string | null {
  let s = raw.replace(/[\s\-()]/g, '');
  if (s.startsWith('+91')) s = s.slice(3);
  else if (/^91\d{10}$/.test(s)) s = s.slice(2);
  else if (/^0\d{10}$/.test(s)) s = s.slice(1);
  return MOBILE_SHAPE.test(s) ? s : null;
}

/** Excel exponent text (9.87654E+09) is a lossy number, never a value to pad. */
export function isExponentText(raw: string): boolean {
  return /^\d+(\.\d+)?E[+-]?\d+$/i.test(raw.trim());
}

/** Trim; replace non-breaking spaces. Empty means "not given". */
export function cleanText(raw: string | undefined): string {
  return (raw ?? '').replace(/\u00a0/g, ' ').trim();
}

/** Formula injection: a text cell starting with = + - @ (not the phone). */
export function startsWithFormulaChar(text: string): boolean {
  return /^[=+\-@\t\r\n]/.test(text);
}

/** Closest candidate by simple edit distance; null when nothing is near. */
export function closestMatch(input: string, options: string[]): string | null {
  const needle = input.trim().toLowerCase();
  let best: { name: string; d: number } | null = null;
  for (const option of options) {
    const d = editDistance(needle, option.toLowerCase());
    if (best === null || d < best.d) best = { name: option, d };
  }
  if (best === null) return null;
  const limit = Math.max(2, Math.floor(needle.length / 3));
  return best.d <= limit ? best.name : null;
}

export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j];
      prev[j] = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        diag + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diag = tmp;
    }
  }
  return prev[b.length];
}

/** Role: Employee, Admin or Viewer; blank means Employee. */
export function matchRole(
  raw: string,
): { value: MembershipRole } | { error: string } {
  if (raw === '') return { value: Role.EMPLOYEE };
  const hit = ROLE_OPTIONS.find((r) => r.toLowerCase() === raw.toLowerCase());
  if (hit === 'Admin') return { value: Role.COMPANY_ADMIN };
  if (hit === 'Viewer') return { value: Role.VIEWER };
  if (hit === 'Employee') return { value: Role.EMPLOYEE };
  const near = closestMatch(raw, [...ROLE_OPTIONS]);
  return {
    error: near
      ? `Role "${raw}" is not one of the options. Did you mean "${near}"?`
      : `Role "${raw}" is not one of the options. Choose Employee, Admin or Viewer.`,
  };
}

/** A date typed with a 2-digit year (05/01/95): the import asks for 4 digits instead of guessing the century. */
export function hasTwoDigitYear(raw: string): boolean {
  return /^\d{1,2}[/-]\d{1,2}[/-]\d{2}$/.test(raw.trim());
}

/** DD/MM/YYYY → YYYY-MM-DD when it is a real calendar date, else null. */
export function parseDmy(raw: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

/** Date of birth: a real past date, giving at least MIN_AGE_YEARS on today. */
export function checkDob(raw: string, todayIso: string): string | null {
  const iso = parseDmy(raw);
  if (iso === null) return null;
  if (iso >= todayIso) return null;
  return isOldEnough(iso, todayIso) ? iso : null;
}
