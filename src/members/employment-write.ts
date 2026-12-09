import {
  ConflictException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { UpdateEmploymentDto } from './dto/update-employment.dto';
import { isOldEnough, MIN_AGE_YEARS } from './employment-rules';

/** The membership columns the employment screens and the import read and write. */
export interface EmploymentRow {
  user_id: string;
  employee_code: string;
  join_date: string | null;
  exit_date: string | null;
  pan: string | null;
  date_of_birth: string | null;
  father_name: string | null;
  mother_name: string | null;
  spouse_name: string | null;
  pf_account_number: string | null;
  uan_number: string | null;
  esi_number: string | null;
  designation: string | null;
  department: string | null;
  bank_account_number: string | null;
  ifsc_code: string | null;
  bank_name: string | null;
}

export const EMPLOYMENT_COLUMN_LIST =
  'user_id, employee_code, join_date, exit_date, pan, date_of_birth, father_name, mother_name, spouse_name, pf_account_number, uan_number, esi_number, designation, department, bank_account_number, ifsc_code, bank_name';

/** Pg reads dates as text, so the pg read returns the same shape the admin read gives. */
export const EMPLOYMENT_SELECT_PG = EMPLOYMENT_COLUMN_LIST.replace(
  /(join_date|exit_date|date_of_birth)/g,
  '$1::text as $1',
);

/** Changed columns, ready for one update. `changedFields` names columns, never values. */
export interface EmploymentUpdate {
  updates: Record<string, string | null>;
  changedFields: string[];
}

/** DTO key → column, for the plain text fields (trim, empty after trim clears). */
export const EMPLOYMENT_TEXT_FIELDS: Array<
  [keyof UpdateEmploymentDto, keyof EmploymentRow]
> = [
  ['pan', 'pan'],
  ['fatherName', 'father_name'],
  ['motherName', 'mother_name'],
  ['spouseName', 'spouse_name'],
  ['pfAccountNumber', 'pf_account_number'],
  ['uanNumber', 'uan_number'],
  ['esiNumber', 'esi_number'],
  ['designation', 'designation'],
  ['department', 'department'],
  ['bankAccountNumber', 'bank_account_number'],
  ['ifscCode', 'ifsc_code'],
  ['bankName', 'bank_name'],
];

/** DTO key → column, for the calendar dates. */
export const EMPLOYMENT_DATE_FIELDS: Array<
  [keyof UpdateEmploymentDto, keyof EmploymentRow]
> = [
  ['joinDate', 'join_date'],
  ['exitDate', 'exit_date'],
  ['dateOfBirth', 'date_of_birth'],
];

/** Absent stays absent; a trimmed-empty string becomes a clear (null). */
export function normalisedText(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** A `YYYY-MM-DD` string that names a real calendar day, returned unchanged; else null. */
export function realCalendarDate(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (
    day.getUTCFullYear() !== y ||
    day.getUTCMonth() !== mo - 1 ||
    day.getUTCDate() !== d
  ) {
    return null;
  }
  return value;
}

/** Absent → undefined (untouched), null or a parsed real date; null if fake. */
export function normalisedDate(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return realCalendarDate(value);
}

/**
 * The pure half of an employment save: dates, age, code and exit rules, then
 * the changed columns. Throws the same 422s the save always threw. `today` is
 * the IST date (passed in so the rule is testable).
 */
export function buildEmploymentUpdate(
  row: EmploymentRow,
  dto: UpdateEmploymentDto,
  today: string,
): EmploymentUpdate {
  // 1. Dates must name real calendar days (2026-02-30 is not one).
  const parsedDates = new Map<string, string | null | undefined>();
  for (const [dtoKey, column] of EMPLOYMENT_DATE_FIELDS) {
    const parsed = normalisedDate(dto[dtoKey]);
    if (parsed === null && dto[dtoKey] !== null && dto[dtoKey] !== undefined) {
      throw new UnprocessableEntityException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: `${String(dtoKey)} is not a real calendar date — write it as YYYY-MM-DD`,
      });
    }
    parsedDates.set(column, parsed);
  }

  // 1b. A date of birth must give an age of at least MIN_AGE_YEARS.
  const dob = parsedDates.get('date_of_birth');
  if (typeof dob === 'string' && !isOldEnough(dob, today)) {
    throw new UnprocessableEntityException({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: `dateOfBirth must give an age of at least ${MIN_AGE_YEARS} years`,
    });
  }

  // 2. The employee code is permanent: null or blank is an attempted clear.
  const newCode = normalisedText(dto.employeeCode);
  if (newCode === null && dto.employeeCode !== undefined) {
    throw new UnprocessableEntityException({
      error_code: ErrorCode.VALIDATION_ERROR,
      message:
        'The employee code is permanent — it can be edited but never removed',
    });
  }

  // 3. Exit rules on the post-write state.
  const resultJoin =
    parsedDates.get('join_date') === undefined
      ? row.join_date
      : (parsedDates.get('join_date') ?? null);
  const resultExit =
    parsedDates.get('exit_date') === undefined
      ? row.exit_date
      : (parsedDates.get('exit_date') ?? null);
  if (resultExit !== null && resultJoin === null) {
    throw new UnprocessableEntityException({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'An exit date needs a joining date — set the joining date first',
    });
  }
  if (resultExit !== null && resultJoin !== null && resultExit < resultJoin) {
    throw new UnprocessableEntityException({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'The exit date cannot be before the joining date',
    });
  }

  // The payload is built column by column — the body is never spread onto the
  // update, so a future DTO field cannot silently become a column write.
  const updates: Record<string, string | null> = {};
  const changedFields: string[] = [];
  const put = (column: keyof EmploymentRow, value: string | null) => {
    if (row[column] === value) return;
    updates[column] = value;
    changedFields.push(column);
  };
  if (newCode !== undefined && newCode !== row.employee_code) {
    updates['employee_code'] = newCode;
    changedFields.push('employee_code');
  }
  for (const [, column] of EMPLOYMENT_DATE_FIELDS) {
    const parsed = parsedDates.get(column);
    if (parsed !== undefined) put(column, parsed);
  }
  for (const [dtoKey, column] of EMPLOYMENT_TEXT_FIELDS) {
    const value = normalisedText(dto[dtoKey]);
    if (value !== undefined) put(column, value);
  }
  return { updates, changedFields };
}

const logger = new Logger('EmploymentWrite');

/** The duplicate-code message: one copy for the probe and the write. */
export function duplicateCodeConflict(code: string): ConflictException {
  return new ConflictException({
    error_code: ErrorCode.DUPLICATE_RESOURCE,
    message: `Employee code ${code} is already used by another member of your company`,
  });
}

/** The employment row of one member of this company, any status; null when not a member. */
export async function readEmploymentInTx(
  tx: PoolClient,
  tenantId: string,
  userId: string,
): Promise<EmploymentRow | null> {
  const res = await tx.query<EmploymentRow>(
    `select ${EMPLOYMENT_SELECT_PG} from public.memberships
      where user_id = $1 and tenant_id = $2`,
    [userId, tenantId],
  );
  return res.rows[0] ?? null;
}

/** The columns `writeEmploymentInTx` may set: a key outside this list never reaches the SQL. */
const WRITABLE_COLUMNS = new Set(
  EMPLOYMENT_COLUMN_LIST.split(', ').filter((c) => c !== 'user_id'),
);

const SHAPE_CHECKS = new Set([
  'memberships_uan_shape_check',
  'memberships_bank_account_shape_check',
  'memberships_pan_shape_check',
  'memberships_ifsc_shape_check',
]);
const JOIN_EXIT_CHECKS = new Set([
  'memberships_exit_needs_join_check',
  'memberships_exit_not_before_join_check',
]);

/**
 * The one pg write behind PATCH employment and the import row (plan 5 P3).
 * Error mapping by constraint name: the employee-code unique index → 409, a
 * field shape CHECK → 422, a join/exit CHECK → 409 (stale read); anything
 * else → 500. Never logs err.detail: on a CHECK it holds the row, PAN/bank/UAN
 * included.
 */
export async function writeEmploymentInTx(
  tx: PoolClient,
  tenantId: string,
  userId: string,
  update: EmploymentUpdate,
): Promise<EmploymentRow> {
  const cols = Object.keys(update.updates);
  if (cols.length === 0 || !cols.every((c) => WRITABLE_COLUMNS.has(c))) {
    throw new Error('writeEmploymentInTx needs known, changed columns');
  }
  const setSql = cols.map((c, i) => `${c} = $${i + 3}`).join(', ');
  try {
    const res = await tx.query<EmploymentRow>(
      `update public.memberships set ${setSql}
        where user_id = $1 and tenant_id = $2
        returning ${EMPLOYMENT_SELECT_PG}`,
      [userId, tenantId, ...cols.map((c) => update.updates[c])],
    );
    if (res.rowCount === 0) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'The person is not a member of this company',
      });
    }
    return res.rows[0];
  } catch (err: unknown) {
    if (err instanceof NotFoundException) throw err;
    const e = err as { code?: string; constraint?: string };
    const constraint = e.constraint ?? '';
    if (
      e.code === '23505' &&
      constraint === 'memberships_tenant_employee_code_key'
    ) {
      throw duplicateCodeConflict(
        String(update.updates['employee_code'] ?? ''),
      );
    }
    if (e.code === '23514' && SHAPE_CHECKS.has(constraint)) {
      throw new UnprocessableEntityException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'The UAN must be exactly 12 digits, the bank account 9 to 18 digits, and PAN and IFSC in their standard format',
      });
    }
    if (e.code === '23514' && JOIN_EXIT_CHECKS.has(constraint)) {
      throw new ConflictException({
        error_code: ErrorCode.EMPLOYMENT_RECORD_CHANGED,
        message:
          'The employment record changed since it was read — reload and try again',
      });
    }
    logger.error('Failed to save the employment record:', {
      code: e.code,
      constraint: e.constraint,
    });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to save the employment record',
    });
  }
}
