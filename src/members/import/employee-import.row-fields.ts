/** The per-field checks behind `checkRowFields` (split out to keep each file small). */
import type { ParsedRow } from './employee-import.parse';
import type { ImportSnapshot } from './employee-import.snapshot';
import { IMPORT_COLUMNS, type ImportColumn } from './employee-import.columns';
import {
  MAX_FUTURE_JOIN_DAYS,
  MAX_SKILLS_PER_ROW,
  checkDob,
  cleanText,
  closestMatch,
  hasTwoDigitYear,
  isExponentText,
  parseDmy,
} from './employee-import.fields';

/** Reports one problem on one column. */
export type FieldReport = (key: ImportColumn['key'], message: string) => void;

/** A column's header without the required star, for messages. */
export const col = (key: ImportColumn['key']): string =>
  IMPORT_COLUMNS.find((c) => c.key === key)?.header.replace(/ \*$/, '') ?? key;

export function blankToNull(raw: string | undefined): string | null {
  const t = cleanText(raw);
  return t === '' ? null : t;
}

export function mobileStatus(
  mobile: string,
  snapshot: ImportSnapshot,
  error: FieldReport,
): void {
  const state = snapshot.phones.get(mobile);
  if (!state) return;
  if (state.blocked === 'staff' || state.blocked === 'disabled') {
    error('mobile', 'This mobile number cannot be used.');
    return;
  }
  if (state.inThisCompany) {
    if (state.inThisCompany.status !== 'removed') {
      error(
        'mobile',
        'This mobile number is already used by someone in your company.',
      );
      return;
    }
    // Removed here: a re-activation (warning in the file rules), unless the
    // person is now live in another company (one live membership per person).
  }
  if (state.liveElsewhere) {
    error(
      'mobile',
      'This mobile number is already registered with another company.',
    );
  }
}

export function resolveSkills(
  raw: string,
  snapshot: ImportSnapshot,
  error: FieldReport,
): string[] {
  if (raw === '') return [];
  const names = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (names.length > MAX_SKILLS_PER_ROW) {
    error(
      'skills',
      `You can add a maximum of ${MAX_SKILLS_PER_ROW} skills for one employee.`,
    );
    return [];
  }
  const ids: string[] = [];
  for (const name of names) {
    const hit = snapshot.skills.find(
      (s) => s.name.toLowerCase() === name.toLowerCase(),
    );
    if (!hit) {
      const near = closestMatch(
        name,
        snapshot.skills.map((s) => s.name),
      );
      error(
        'skills',
        near
          ? `"${name}" is not in the skills list. Did you mean "${near}"?`
          : `"${name}" is not a valid skill. Please check the skills list.`,
      );
    } else if (!ids.includes(hit.id)) ids.push(hit.id);
  }
  return ids;
}

export function joinDateField(
  raw: string | undefined,
  todayIso: string,
  error: FieldReport,
  warning: FieldReport,
): string | null {
  const text = cleanText(raw);
  if (text === '') return null;
  if (hasTwoDigitYear(text)) {
    error(
      'dateOfJoining',
      'Please enter the year using all 4 digits. Example: 05/01/2026.',
    );
    return null;
  }
  const iso = parseDmy(text);
  if (iso === null) {
    error(
      'dateOfJoining',
      'Please enter a valid joining date in DD/MM/YYYY format. Example: 05/01/2026.',
    );
    return null;
  }
  if (iso > addDays(todayIso, MAX_FUTURE_JOIN_DAYS)) {
    error(
      'dateOfJoining',
      'Joining date cannot be more than one year from today.',
    );
  } else if (iso > todayIso) {
    warning(
      'dateOfJoining',
      "This employee's joining date is in the future. This is allowed for employees who will join later.",
    );
  }
  return iso;
}

export function dateOfBirthField(
  raw: string | undefined,
  todayIso: string,
  error: FieldReport,
): string | null {
  const text = cleanText(raw);
  if (text === '') return null;
  if (hasTwoDigitYear(text)) {
    error(
      'dateOfBirth',
      'Please enter the year using all 4 digits. Example: 20/03/1995.',
    );
    return null;
  }
  const iso = parseDmy(text);
  if (iso === null) {
    error(
      'dateOfBirth',
      'Please enter a valid date of birth in DD/MM/YYYY format.',
    );
    return null;
  }
  if (iso >= todayIso) {
    error('dateOfBirth', 'Date of birth cannot be today or a future date.');
    return null;
  }
  if (checkDob(text, todayIso) === null) {
    error('dateOfBirth', 'The employee must be at least 14 years old.');
    return null;
  }
  return iso;
}

export function optionalShape(
  key: ImportColumn['key'],
  value: string,
  shape: RegExp,
  message: string,
  error: FieldReport,
): string {
  if (value === '') return '';
  if (!shape.test(value)) error(key, message);
  return value;
}

/**
 * A number-shaped account column. A numeric cell is an error (leading zeros
 * and digits past 15 are already lost); exponent text is an error too.
 */
export function optionalNumeric(
  key: ImportColumn['key'],
  v: ParsedRow['values'],
  row: ParsedRow,
  shape: RegExp,
  message: string,
  error: FieldReport,
): string | null {
  const value = cleanText(v[key]);
  if (value === '') return null;
  if (row.numericColumns.includes(key) || isExponentText(value)) {
    error(
      key,
      'Please change this Excel column to Text and enter the number again.',
    );
    return null;
  }
  if (!shape.test(value)) {
    error(key, message);
    return null;
  }
  return value;
}

/** YYYY-MM-DD plus N days, computed in UTC so the date does not drift. */
function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
