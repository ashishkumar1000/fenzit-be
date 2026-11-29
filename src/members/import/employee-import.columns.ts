/**
 * The single column catalogue for the employee bulk import (spec: scenarios §3).
 * The template (story 3), the parser and validator (story 4) and the
 * error-rows file (story 7) all read this list, so they never drift apart.
 */

export const TEMPLATE_VERSION = 1;
export const TEMPLATE_VERSION_TEXT = `fenzit-employee-template:v${TEMPLATE_VERSION}`;

export const MAX_ROWS = 500;
export const MAX_BYTES = 5 * 1024 * 1024;
/** Longest text one cell may hold (parse and the row DTO share it); longer means a crafted or corrupt file. */
export const MAX_CELL_CHARS = 1000;

export const SHEET_INSTRUCTIONS = 'Instructions';
export const SHEET_EMPLOYEES = 'Employees';
export const SHEET_LISTS = 'Lists';

/** Marker on the greyed example row; the parser skips it. */
export const EXAMPLE_MARKER = 'EXAMPLE – delete me';

export const ROLE_OPTIONS = ['Employee', 'Admin', 'Viewer'] as const;

/** Last column of the error-rows file (plan 7 P9); a re-upload treats it as known, not ignored. */
export const ISSUE_HEADER = 'Issue';

export type ColumnKind = 'text' | 'date' | 'list';

export interface ImportColumn {
  /** Stable key used by the API DTO and the parser. */
  key: string;
  /** Exact Excel header text. Required headers end with ` *`. */
  header: string;
  required: boolean;
  /** Plain-English rule, shown in the header note and the Instructions sheet. */
  rule: string;
  example: string;
  /** Why we ask, shown on the Instructions sheet. */
  purpose: string;
  kind: ColumnKind;
  /** Max characters after cleaning; null when the rule is a format, not a length. */
  max: number | null;
  /** Text-formatted in the template so leading zeros survive (plan 3 P3). */
  keepAsText: boolean;
}

const col = (c: ImportColumn): ImportColumn => c;

export const IMPORT_COLUMNS: readonly ImportColumn[] = [
  col({
    key: 'fullName',
    header: 'Full name *',
    required: true,
    rule: '1 to 80 characters',
    example: 'Amit Sharma',
    purpose:
      'Shown everywhere (jobs, attendance, payslips) and in the invite SMS',
    kind: 'text',
    max: 80,
    keepAsText: false,
  }),
  col({
    key: 'mobile',
    header: 'Mobile number *',
    required: true,
    rule: '10 digits, starts with 6 to 9 (+91 is assumed)',
    example: '9876543210',
    purpose:
      'It is their login. The invite SMS and OTP go here. Must be unique.',
    kind: 'text',
    max: null,
    keepAsText: true,
  }),
  col({
    key: 'role',
    header: 'Role',
    required: false,
    rule: 'Employee, Admin or Viewer. Default Employee.',
    example: 'Employee',
    purpose: 'Decides what they can see and do in the app',
    kind: 'list',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'reportsTo',
    header: 'Reports to',
    required: false,
    rule: "Manager's mobile number or employee code. Must be an existing member or a row in this file. Not allowed for an Admin.",
    example: '9123456780',
    purpose: 'Leave approvals and team views. Default: the company owner.',
    kind: 'text',
    max: null,
    keepAsText: true,
  }),
  col({
    key: 'skills',
    header: 'Skills',
    required: false,
    rule: 'Skill names from the list, comma-separated, max 20',
    example: 'AC Service, Electrician',
    purpose: 'Job assignment: matching employees to jobs',
    kind: 'list',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'employeeCode',
    header: 'Employee code',
    required: false,
    rule: 'Max 50 characters, unique in the company. Blank gives EMP-NNN.',
    example: 'EMP-101',
    purpose: "Company's own ID. Shown on payslips and reports.",
    kind: 'text',
    max: 50,
    keepAsText: true,
  }),
  col({
    key: 'designation',
    header: 'Designation',
    required: false,
    rule: 'Max 100 characters',
    example: 'Senior Technician',
    purpose: 'Payslip and profile',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'department',
    header: 'Department',
    required: false,
    rule: 'Max 100 characters',
    example: 'Field Service',
    purpose: 'Payslip, reports and filters',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'dateOfJoining',
    header: 'Date of joining (DD/MM/YYYY)',
    required: false,
    rule: 'A valid date, DD/MM/YYYY',
    example: '05/01/2026',
    purpose: 'Payroll proration, leave eligibility and attendance start',
    kind: 'date',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'office',
    header: 'Office',
    required: false,
    rule: "Office name from the dropdown (this company's offices). Employee role only.",
    example: 'Head Office',
    purpose: 'Attendance geofence: where they mark attendance',
    kind: 'list',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'dateOfBirth',
    header: 'Date of birth (DD/MM/YYYY)',
    required: false,
    rule: 'A valid date in the past, giving an age of at least 14',
    example: '20/03/1995',
    purpose: 'PF and ESI forms, records',
    kind: 'date',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'fathersName',
    header: "Father's name",
    required: false,
    rule: 'Max 100 characters',
    example: 'Rakesh Sharma',
    purpose: 'PF forms (statutory)',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'mothersName',
    header: "Mother's name",
    required: false,
    rule: 'Max 100 characters',
    example: 'Sunita Sharma',
    purpose: 'Records',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'spousesName',
    header: "Spouse's name",
    required: false,
    rule: 'Max 100 characters',
    example: '',
    purpose: 'PF nominee forms',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'pan',
    header: 'PAN',
    required: false,
    rule: 'Format ABCDE1234F. Converted to capitals.',
    example: 'ABCDE1234F',
    purpose: 'TDS on salary, Form 16',
    kind: 'text',
    max: 10,
    keepAsText: true,
  }),
  col({
    key: 'uan',
    header: 'UAN',
    required: false,
    rule: 'Exactly 12 digits',
    example: '100123456789',
    purpose: 'PF contribution',
    kind: 'text',
    max: 12,
    keepAsText: true,
  }),
  col({
    key: 'pfAccount',
    header: 'PF account number',
    required: false,
    rule: 'Max 50 characters',
    example: 'GJ/AHM/12345/000/0001',
    purpose: 'PF contribution',
    kind: 'text',
    max: 50,
    keepAsText: true,
  }),
  col({
    key: 'bankAccount',
    header: 'Bank account number',
    required: false,
    rule: '9 to 18 digits, kept as text',
    example: '001234567890',
    purpose: 'Salary payout',
    kind: 'text',
    max: 18,
    keepAsText: true,
  }),
  col({
    key: 'ifsc',
    header: 'IFSC',
    required: false,
    rule: 'Format ABCD0XXXXXX. Converted to capitals.',
    example: 'HDFC0001234',
    purpose: 'Salary payout',
    kind: 'text',
    max: 11,
    keepAsText: false,
  }),
  col({
    key: 'bankName',
    header: 'Bank name',
    required: false,
    rule: 'Max 100 characters',
    example: 'HDFC Bank',
    purpose: 'Salary payout',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
];

/** Required headers, in catalogue order. */
export const REQUIRED_HEADERS = IMPORT_COLUMNS.filter((c) => c.required).map(
  (c) => c.header,
);
