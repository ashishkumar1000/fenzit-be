/**
 * The single column catalogue for the employee bulk import (spec: scenarios §3).
 * The template (story 3), the parser and validator (story 4) and the
 * error-rows file (story 7) all read this list, so they never drift apart.
 */

export const TEMPLATE_VERSION = 2;
export const TEMPLATE_VERSION_TEXT = `fenzit-employee-template:v${TEMPLATE_VERSION}`;

export const MAX_ROWS = 500;
export const MAX_BYTES = 5 * 1024 * 1024;
/** Longest text one cell may hold (parse and the row DTO share it); longer means a crafted or corrupt file. */
export const MAX_CELL_CHARS = 1000;

export const SHEET_INSTRUCTIONS = 'Instructions';
export const SHEET_EMPLOYEES = 'Employees';
export const SHEET_LISTS = 'Lists';

/** Marker on the greyed example row; the parser skips it. */
export const EXAMPLE_MARKER = 'SAMPLE ROW – You can delete this row';

export const ROLE_OPTIONS = ['Employee', 'Admin', 'Viewer'] as const;

/** Last column of the error-rows file (plan 7 P9); a re-upload treats it as known, not ignored. */
export const ISSUE_HEADER = 'What needs fixing?';

export type ColumnKind = 'text' | 'date' | 'list';

export interface ImportColumn {
  /** Stable key used by the API DTO and the parser. */
  key: string;
  /** Exact Excel header text. Required headers end with ` *`. */
  header: string;
  /** Old or alternative header texts accepted when the file is read. */
  aliases?: string[];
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
    rule: 'Enter 1 to 80 characters.',
    example: 'Amit Sharma',
    purpose:
      'This name appears across the app, including tasks, attendance, salary slips and invitation SMS.',
    kind: 'text',
    max: 80,
    keepAsText: false,
  }),
  col({
    key: 'mobile',
    header: 'Mobile number *',
    required: true,
    rule: 'Enter 10 digits starting with 6, 7, 8 or 9. The country code +91 is added automatically.',
    example: '9876543210',
    purpose:
      'Employees use this number to log in and receive invitation messages and OTP codes. Each employee must have a unique number.',
    kind: 'text',
    max: null,
    keepAsText: true,
  }),
  col({
    key: 'role',
    header: 'Access type',
    aliases: ['Role'],
    required: false,
    rule: 'Select Employee, Admin or Viewer. Default: Employee.',
    example: 'Employee',
    purpose: 'Decides which information and features the employee can access.',
    kind: 'list',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'reportsTo',
    header: 'Manager',
    aliases: ['Reports to'],
    required: false,
    rule: "Enter the manager's mobile number or employee ID. The manager must already be in the company or included in this file.",
    example: '9123456780',
    purpose:
      "Used to decide who approves leave and manages the employee's team. If left blank, the company owner is assigned by default.",
    kind: 'text',
    max: null,
    keepAsText: true,
  }),
  col({
    key: 'skills',
    header: 'Work skills',
    aliases: ['Skills'],
    required: false,
    rule: 'Enter skills from the list, separated by commas. Maximum 20 skills.',
    example: 'AC Service, Electrician',
    purpose: 'Helps assign the right jobs to employees based on their skills.',
    kind: 'list',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'employeeCode',
    header: 'Employee ID',
    aliases: ['Employee code'],
    required: false,
    rule: 'Enter up to 50 characters. It must be unique in your company. If left blank, the system creates one automatically.',
    example: 'EMP-101',
    purpose:
      "Your company's employee ID. It appears on salary slips and reports.",
    kind: 'text',
    max: 50,
    keepAsText: true,
  }),
  col({
    key: 'designation',
    header: 'Job title',
    aliases: ['Designation'],
    required: false,
    rule: 'Enter up to 100 characters.',
    example: 'Senior Technician',
    purpose: "Shows the employee's job title on their profile and salary slip.",
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'department',
    header: 'Department',
    required: false,
    rule: 'Enter up to 100 characters.',
    example: 'Field Service',
    purpose: 'Helps organise employees and prepare reports.',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'dateOfJoining',
    header: 'Joining date (DD/MM/YYYY)',
    aliases: ['Date of joining (DD/MM/YYYY)'],
    required: false,
    rule: 'Enter a valid date in DD/MM/YYYY format.',
    example: '05/01/2026',
    purpose:
      'Used to calculate salary, leave eligibility and attendance start date.',
    kind: 'date',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'office',
    header: 'Office',
    required: false,
    rule: "Select an office from your company's list.",
    example: 'Head Office',
    purpose:
      'Helps check whether employees are marking attendance at the correct location.',
    kind: 'list',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'dateOfBirth',
    header: 'Date of birth (DD/MM/YYYY)',
    required: false,
    rule: 'Enter a valid date in DD/MM/YYYY format. Employee must be at least 14 years old.',
    example: '20/03/1995',
    purpose: 'Used for employee records and required PF and ESI documents.',
    kind: 'date',
    max: null,
    keepAsText: false,
  }),
  col({
    key: 'fathersName',
    header: "Father's name",
    required: false,
    rule: 'Enter up to 100 characters.',
    example: 'Rakesh Sharma',
    purpose: 'Needed for PF-related documents.',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'mothersName',
    header: "Mother's name",
    required: false,
    rule: 'Enter up to 100 characters.',
    example: 'Sunita Sharma',
    purpose: 'Used for employee records.',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'spousesName',
    header: "Spouse's name",
    required: false,
    rule: 'Enter up to 100 characters.',
    example: '',
    purpose: 'Used for PF nominee details.',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
  col({
    key: 'pan',
    header: 'PAN number',
    aliases: ['PAN'],
    required: false,
    rule: 'Enter 5 letters, 4 numbers and 1 letter. The system converts letters to capital letters.',
    example: 'ABCDE1234F',
    purpose: 'Used for salary tax calculations and Form 16.',
    kind: 'text',
    max: 10,
    keepAsText: true,
  }),
  col({
    key: 'uan',
    header: 'UAN number',
    aliases: ['UAN'],
    required: false,
    rule: 'Enter exactly 12 numbers.',
    example: '100123456789',
    purpose: 'Used for PF contributions.',
    kind: 'text',
    max: 12,
    keepAsText: true,
  }),
  col({
    key: 'esiNumber',
    header: 'ESI number',
    aliases: ['ESI', 'ESIC number', 'ESI IP number'],
    required: false,
    rule: 'Enter exactly 10 numbers.',
    example: '1234567890',
    purpose: 'Used for ESI contributions.',
    kind: 'text',
    max: 10,
    keepAsText: true,
  }),
  col({
    key: 'pfAccount',
    header: 'PF account number',
    required: false,
    rule: 'Enter up to 50 characters.',
    example: 'GJ/AHM/12345/000/0001',
    purpose: 'Used for PF contributions.',
    kind: 'text',
    max: 50,
    keepAsText: true,
  }),
  col({
    key: 'bankAccount',
    header: 'Bank account number',
    required: false,
    rule: 'Enter 9 to 18 numbers. Keep the value as text in Excel.',
    example: '001234567890',
    purpose: "Used to transfer salary to the employee's bank account.",
    kind: 'text',
    max: 18,
    keepAsText: true,
  }),
  col({
    key: 'ifsc',
    header: 'IFSC code',
    aliases: ['IFSC'],
    required: false,
    rule: "Enter the bank's IFSC code. The system converts letters to capital letters.",
    example: 'HDFC0001234',
    purpose: "Used to identify the employee's bank branch for salary payments.",
    kind: 'text',
    max: 11,
    keepAsText: false,
  }),
  col({
    key: 'bankName',
    header: 'Bank name',
    required: false,
    rule: 'Enter up to 100 characters.',
    example: 'HDFC Bank',
    purpose: 'Used for salary payments.',
    kind: 'text',
    max: 100,
    keepAsText: false,
  }),
];

/** Required headers, in catalogue order. */
export const REQUIRED_HEADERS = IMPORT_COLUMNS.filter((c) => c.required).map(
  (c) => c.header,
);
