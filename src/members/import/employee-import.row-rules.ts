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
  if (fullName === '') error('fullName', 'Full name is required.');
  else if (fullName.length > 80)
    error('fullName', 'Full name must be 80 characters or fewer.');
  else if (/^\d+$/.test(fullName) || fullName.length === 1) {
    warning('fullName', 'This name looks odd. Check it is the full name.');
  }

  const rawMobile = cleanText(v.mobile);
  let mobile: string | null = null;
  if (rawMobile === '') error('mobile', 'Mobile number is required.');
  else if (isExponentText(rawMobile)) {
    error('mobile', 'Format this column as Text and type the number again.');
  } else {
    mobile = cleanMobile(rawMobile);
    if (mobile === null) {
      error(
        'mobile',
        'Mobile number must be 10 digits and start with 6, 7, 8 or 9.',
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
          ? `Office "${officeName}" is not one of this company's offices. Did you mean "${near}"?`
          : `Office "${officeName}" is not one of this company's offices. Pick one from the list.`,
      );
    } else officeId = hit.id;
    if (officeId !== null && roleValue !== Role.EMPLOYEE) {
      error(
        'office',
        'Office is only for the Employee role. Leave it blank for an Admin or Viewer.',
      );
    }
  }

  const skillIds = resolveSkills(cleanText(v.skills), snapshot, error);

  const reportsToRaw = cleanText(v.reportsTo);
  if (reportsToRaw !== '' && roleValue === Role.COMPANY_ADMIN) {
    error(
      'reportsTo',
      'An Admin cannot have a manager. Leave Reports to blank.',
    );
  }

  const employeeCode = cleanText(v.employeeCode);
  if (employeeCode.length > 50)
    error('employeeCode', 'Employee code must be 50 characters or fewer.');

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
      error(key, `${col(key)} must be ${max} characters or fewer.`);
  }

  // A number in a text-only column has already lost leading zeros (007 → 7), plan 4 P3.
  for (const key of [
    'employeeCode',
    'reportsTo',
    'pan',
    'pfAccount',
  ] as const) {
    if (row.numericColumns.includes(key)) {
      error(key, 'Format this column as Text and type the value again.');
    }
  }

  const joinDate = joinDateField(v.dateOfJoining, todayIso, error, warning);
  const dateOfBirth = dateOfBirthField(v.dateOfBirth, todayIso, error);
  if (joinDate !== null && dateOfBirth !== null && joinDate <= dateOfBirth) {
    error('dateOfJoining', 'Joining date must be after the date of birth.');
  }

  const pan = optionalShape(
    'pan',
    cleanText(v.pan).toUpperCase(),
    PAN_SHAPE,
    'PAN must be 5 letters, 4 digits and 1 letter (like ABCDE1234F).',
    error,
  );
  const ifsc = optionalShape(
    'ifsc',
    cleanText(v.ifsc).toUpperCase(),
    IFSC_SHAPE,
    'IFSC must be 4 letters, then 0, then 6 letters or digits (like HDFC0001234).',
    error,
  );
  const uan = optionalNumeric(
    'uan',
    v,
    row,
    UAN_SHAPE,
    'UAN must be exactly 12 digits.',
    error,
  );
  const bankAccount = optionalNumeric(
    'bankAccount',
    v,
    row,
    BANK_ACCOUNT_SHAPE,
    'Bank account number must be 9 to 18 digits.',
    error,
  );

  for (const column of IMPORT_COLUMNS) {
    if (column.key === 'mobile' || column.kind === 'date') continue;
    const text = cleanText(v[column.key]);
    // "+91 98765 43210" in Reports to is a manager's mobile, not a formula.
    if (column.key === 'reportsTo' && cleanMobile(text) !== null) continue;
    if (startsWithFormulaChar(text)) {
      error(column.key, `${col(column.key)} cannot start with =, +, - or @.`);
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
