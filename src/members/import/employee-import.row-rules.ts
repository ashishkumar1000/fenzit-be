import {
  BANK_ACCOUNT_SHAPE,
  IFSC_SHAPE,
  PAN_SHAPE,
  UAN_SHAPE,
} from '../employment-rules';
import {
  blankToNull,
  col,
  dateOfBirthField,
  joinDateField,
  mobileStatus,
  optionalNumeric,
  optionalShape,
  resolveSkills,
} from './employee-import.row-fields';
import { Role, type MembershipRole } from '../../common/enums/role.enum';
import type { ParsedRow } from './employee-import.parse';
import type { ImportSnapshot } from './employee-import.snapshot';
import {
  cleanMobile,
  cleanText,
  closestMatch,
  isExponentText,
  matchRole,
  startsWithFormulaChar,
} from './employee-import.fields';
import { IMPORT_COLUMNS, type ImportColumn } from './employee-import.columns';

export interface RowIssue {
  column: string;
  level: 'error' | 'warning';
  message: string;
}

/** A row after cleaning: the values the commit step will write. */
export interface CleanRow {
  rowNumber: number;
  fullName: string;
  mobile: string | null;
  role: MembershipRole;
  officeId: string | null;
  skillIds: string[];
  reportsToRaw: string;
  employeeCode: string | null;
  designation: string | null;
  department: string | null;
  joinDate: string | null;
  dateOfBirth: string | null;
  fathersName: string | null;
  mothersName: string | null;
  spousesName: string | null;
  pan: string | null;
  uan: string | null;
  pfAccount: string | null;
  bankAccount: string | null;
  ifsc: string | null;
  bankName: string | null;
}

/** Every per-row rule, in one pass. Returns the cleaned row and its issues. */
export function checkRowFields(
  row: ParsedRow,
  snapshot: ImportSnapshot,
  todayIso: string,
): { clean: CleanRow; issues: RowIssue[] } {
  const issues: RowIssue[] = [];
  const v = row.values;
  const error = (key: ImportColumn['key'], message: string) =>
    issues.push({ column: col(key), level: 'error', message });
  const warning = (key: ImportColumn['key'], message: string) =>
    issues.push({ column: col(key), level: 'warning', message });

  const fullName = cleanText(v.fullName);
  if (fullName === '')
    error('fullName', "Please enter the employee's full name.");
  else if (fullName.length > 80)
    error(
      'fullName',
      "The employee's name cannot be longer than 80 characters.",
    );
  else if (/^\d+$/.test(fullName) || fullName.length === 1) {
    warning(
      'fullName',
      'This name does not look correct. Please check and enter the full name.',
    );
  }

  const rawMobile = cleanText(v.mobile);
  let mobile: string | null = null;
  if (rawMobile === '')
    error('mobile', "Please enter the employee's mobile number.");
  else if (isExponentText(rawMobile)) {
    error(
      'mobile',
      'Please change this Excel column to Text and enter the number again.',
    );
  } else {
    mobile = cleanMobile(rawMobile);
    if (mobile === null) {
      error(
        'mobile',
        'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.',
      );
    } else {
      mobileStatus(mobile, snapshot, error);
    }
  }

  const role = matchRole(cleanText(v.role));
  let roleValue: CleanRow['role'] = Role.EMPLOYEE;
  if ('error' in role) error('role', role.error);
  else roleValue = role.value;

  const officeName = cleanText(v.office);
  let officeId: string | null = null;
  if (officeName !== '') {
    const hit = snapshot.offices.find(
      (o) => o.name.toLowerCase() === officeName.toLowerCase(),
    );
    if (!hit) {
      const near = closestMatch(
        officeName,
        snapshot.offices.map((o) => o.name),
      );
      error(
        'office',
        near
          ? `"${officeName}" is not listed as a company office. Did you mean "${near}"?`
          : `"${officeName}" is not a company office. Please select an office from the list.`,
      );
    } else officeId = hit.id;
    if (officeId !== null && roleValue !== Role.EMPLOYEE) {
      error(
        'office',
        'Only employees need an office. Leave this field empty for Admin or Viewer.',
      );
    }
  }

  const skillIds = resolveSkills(cleanText(v.skills), snapshot, error);

  const reportsToRaw = cleanText(v.reportsTo);
  if (reportsToRaw !== '' && roleValue === Role.COMPANY_ADMIN) {
    error(
      'reportsTo',
      'An Admin cannot have a manager. Please leave the Manager field empty.',
    );
  }

  const employeeCode = cleanText(v.employeeCode);
  if (employeeCode.length > 50)
    error('employeeCode', 'Employee ID cannot be longer than 50 characters.');

  const textLimits: [ImportColumn['key'], number][] = [
    ['designation', 100],
    ['department', 100],
    ['fathersName', 100],
    ['mothersName', 100],
    ['spousesName', 100],
    ['pfAccount', 50],
    ['bankName', 100],
  ];
  for (const [key, max] of textLimits) {
    const text = cleanText(v[key]);
    if (text.length > max)
      error(key, `${col(key)} cannot be longer than ${max} characters.`);
  }

  // A number in a text-only column has already lost leading zeros (007 → 7), plan 4 P3.
  for (const key of [
    'employeeCode',
    'reportsTo',
    'pan',
    'pfAccount',
  ] as const) {
    if (row.numericColumns.includes(key)) {
      error(
        key,
        'Please change this Excel column to Text and enter the value again.',
      );
    }
  }

  const joinDate = joinDateField(v.dateOfJoining, todayIso, error, warning);
  const dateOfBirth = dateOfBirthField(v.dateOfBirth, todayIso, error);
  if (joinDate !== null && dateOfBirth !== null && joinDate <= dateOfBirth) {
    error(
      'dateOfJoining',
      "Joining date must be after the employee's date of birth.",
    );
  }

  const pan = optionalShape(
    'pan',
    cleanText(v.pan).toUpperCase(),
    PAN_SHAPE,
    'Enter PAN in the correct format: 5 letters, 4 numbers and 1 letter. Example: ABCDE1234F.',
    error,
  );
  const ifsc = optionalShape(
    'ifsc',
    cleanText(v.ifsc).toUpperCase(),
    IFSC_SHAPE,
    'Enter a valid IFSC code. Example: HDFC0001234.',
    error,
  );
  const uan = optionalNumeric(
    'uan',
    v,
    row,
    UAN_SHAPE,
    'UAN must contain exactly 12 numbers.',
    error,
  );
  const bankAccount = optionalNumeric(
    'bankAccount',
    v,
    row,
    BANK_ACCOUNT_SHAPE,
    'Bank account number must contain 9 to 18 numbers.',
    error,
  );

  for (const column of IMPORT_COLUMNS) {
    if (column.key === 'mobile' || column.kind === 'date') continue;
    const text = cleanText(v[column.key]);
    // "+91 98765 43210" in Reports to is a manager's mobile, not a formula.
    if (column.key === 'reportsTo' && cleanMobile(text) !== null) continue;
    if (startsWithFormulaChar(text)) {
      error(
        column.key,
        `${col(column.key)} cannot start with these symbols: =, +, - or @.`,
      );
    }
  }

  const clean: CleanRow = {
    rowNumber: row.rowNumber,
    fullName,
    mobile,
    role: roleValue,
    officeId,
    skillIds,
    reportsToRaw,
    employeeCode: employeeCode === '' ? null : employeeCode,
    designation: blankToNull(v.designation),
    department: blankToNull(v.department),
    joinDate,
    dateOfBirth,
    fathersName: blankToNull(v.fathersName),
    mothersName: blankToNull(v.mothersName),
    spousesName: blankToNull(v.spousesName),
    pan: pan === '' ? null : pan,
    uan,
    pfAccount: blankToNull(v.pfAccount),
    bankAccount,
    ifsc: ifsc === '' ? null : ifsc,
    bankName: blankToNull(v.bankName),
  };
  return { clean, issues };
}
