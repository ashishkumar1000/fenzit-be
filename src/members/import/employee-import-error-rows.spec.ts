import ExcelJS from 'exceljs';
import {
  ERROR_ROWS_FILENAME,
  ERROR_ROWS_ISSUE_HEADER,
  buildErrorRowsWorkbook,
  errorRowsValues,
} from './employee-import-error-rows';
import {
  IMPORT_COLUMNS,
  ISSUE_HEADER,
  SHEET_EMPLOYEES,
} from './employee-import.columns';
import { parseEmployeeFile } from './employee-import.parse';
import type { ImportRowDto } from './dto/validate-import.dto';
import type { ValidationOutput } from './employee-import.validate';

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const output: ValidationOutput = {
  results: [
    {
      rowNumber: 2,
      status: 'error',
      issues: [
        { column: 'Full name', level: 'error', message: 'Name is missing.' },
        { column: 'Mobile number', level: 'warning', message: 'Warning only.' },
        {
          column: 'Mobile number',
          level: 'error',
          message: 'Mobile is invalid.',
        },
      ],
    },
    {
      rowNumber: 3,
      status: 'error',
      issues: [
        {
          column: 'Mobile number',
          level: 'warning',
          message: 'Only a warning.',
        },
      ],
    },
    {
      rowNumber: 4,
      status: 'error',
      issues: [],
    },
    {
      rowNumber: 5,
      status: 'warning',
      issues: [
        { column: 'Full name', level: 'warning', message: 'Check the name.' },
      ],
    },
  ],
  counts: { total: 4, ready: 0, warning: 1, error: 3 },
};

const rows: ImportRowDto[] = [
  {
    rowNumber: 2,
    fullName: '=SUM(A1)',
    mobile: '9111111111',
    employeeCode: '000123',
    skills: 'AC Service, Electrician',
  },
  {
    rowNumber: 3,
    fullName: 'Ravi',
    mobile: '9222222222',
    designation: '+Lead',
  },
  { rowNumber: 4, fullName: 'Meena', mobile: '9333333333', bankName: '-Bank' },
  { rowNumber: 5, fullName: 'Warning Row', mobile: '9444444444' },
];

describe('employee import error-rows file', () => {
  it('exposes the Issue column header and stable file name', () => {
    expect(ERROR_ROWS_ISSUE_HEADER).toBe(ISSUE_HEADER);
    expect(ERROR_ROWS_FILENAME).toBe('fenzit-employees-error-rows.xlsx');
  });

  it('keeps only rows still in error, joins their error issues, and escapes formulas', () => {
    const values = errorRowsValues(rows, output);
    expect(values).toHaveLength(3);
    expect(values.map((v) => v.fullName)).toEqual([
      "'=SUM(A1)",
      'Ravi',
      'Meena',
    ]);
    expect(values.map((v) => v.mobile)).toEqual([
      '9111111111',
      '9222222222',
      '9333333333',
    ]);

    const first = values[0];
    expect(first.fullName).toBe("'=SUM(A1)");
    expect(first.mobile).toBe('9111111111');
    expect(first.employeeCode).toBe('000123');
    expect(first.bankAccount).toBe('');
    expect(first[ISSUE_HEADER]).toBe('Name is missing. Mobile is invalid.');
    expect(Object.keys(first)).toEqual([
      ...IMPORT_COLUMNS.map((c) => c.key),
      ISSUE_HEADER,
    ]);

    // A warning is not an error, so it is not repeated as the reason.
    expect(values[1].designation).toBe("'+Lead");
    expect(values[1][ISSUE_HEADER]).toBe('');
    expect(values[2].bankName).toBe("'-Bank");
    expect(values[2][ISSUE_HEADER]).toBe('');
  });

  it('escapes a leading apostrophe in a cell value so Excel never evaluates it', () => {
    const values = errorRowsValues(
      [{ rowNumber: 2, fullName: "'already quoted", mobile: '9111111111' }],
      {
        results: [
          {
            rowNumber: 2,
            status: 'error',
            issues: [{ column: 'Full name', level: 'error', message: 'Bad.' }],
          },
        ],
        counts: { total: 1, ready: 0, warning: 0, error: 1 },
      },
    );
    expect(values[0].fullName).toBe("''already quoted");
  });

  it('ignores validation results for rows no longer on the review screen', () => {
    const values = errorRowsValues(rows.slice(0, 1), {
      results: [
        {
          rowNumber: 9,
          status: 'error',
          issues: [{ column: 'Full name', level: 'error', message: 'Other.' }],
        },
      ],
      counts: { total: 1, ready: 0, warning: 0, error: 1 },
    });
    expect(values).toEqual([]);
  });

  it('builds an .xlsx with the Issue column that re-uploads as a valid current template', async () => {
    const values = errorRowsValues(rows, output);
    const file = await buildErrorRowsWorkbook(
      { offices: ['Head Office'], skills: ['AC Service'] },
      values,
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file as unknown as Parameters<typeof wb.xlsx.load>[0]);
    const sheet = wb.getWorksheet(SHEET_EMPLOYEES)!;
    expect(sheet.getCell(1, IMPORT_COLUMNS.length + 1).value).toBe(
      ERROR_ROWS_ISSUE_HEADER,
    );
    expect(sheet.getCell(3, 1).value).toBe("'=SUM(A1)");
    expect(sheet.getCell(3, IMPORT_COLUMNS.length + 1).value).toBe(
      'Name is missing. Mobile is invalid.',
    );

    const parsed = await parseEmployeeFile(file, XLSX_MIME);
    expect(parsed.ignoredColumns).toEqual([]);
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[0]).toMatchObject({
      rowNumber: 3,
      values: {
        fullName: '=SUM(A1)',
        mobile: '9111111111',
        employeeCode: '000123',
      },
    });
  });
});
