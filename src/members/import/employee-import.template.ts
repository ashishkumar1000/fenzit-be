import { randomBytes } from 'crypto';
import ExcelJS from 'exceljs';
import {
  EXAMPLE_MARKER,
  IMPORT_COLUMNS,
  ISSUE_HEADER,
  MAX_ROWS,
  ROLE_OPTIONS,
  SHEET_EMPLOYEES,
  SHEET_INSTRUCTIONS,
  SHEET_LISTS,
  TEMPLATE_VERSION_TEXT,
} from './employee-import.columns';

export const EMPLOYEE_TEMPLATE_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const EMPLOYEE_TEMPLATE_FILENAME = 'fenzit-employees-template.xlsx';

/** The company's own lookup data, read at download time. */
export interface ImportLists {
  offices: string[];
  skills: string[];
}

const HEADER_FILL = 'FF2148DD';
const OPTIONAL_FILL = 'FF5B6170';
const EXAMPLE_FILL = 'FFEFEFEF';
/** Data rows that get dropdowns: the example row (2) plus MAX_ROWS. */
const LAST_DROPDOWN_ROW = MAX_ROWS + 2;
/** Lock with a random, unknown password. A low spin count keeps the download fast. */
const LOCK_SPIN_COUNT = 1000;

const ROLE_COL = IMPORT_COLUMNS.findIndex((c) => c.key === 'role') + 1;
const OFFICE_COL = IMPORT_COLUMNS.findIndex((c) => c.key === 'office') + 1;

/**
 * Builds the import workbook: Instructions, Employees and a hidden, locked
 * Lists sheet. `rows` is optional: story 7 passes the failed rows so the
 * error-rows file keeps the same Lists sheet and version cell and uploads back.
 * Row 1 is the header, row 2 the example, data from row 3.
 */
export async function buildImportWorkbook(
  lists: ImportLists,
  rows: Record<string, string>[] = [],
  options: { issueColumn?: boolean } = {},
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Fenzit';
  const instructions = workbook.addWorksheet(SHEET_INSTRUCTIONS);
  const employees = workbook.addWorksheet(SHEET_EMPLOYEES);
  const listsSheet = workbook.addWorksheet(SHEET_LISTS);

  writeInstructions(instructions);
  writeEmployees(employees, lists, rows, options.issueColumn === true);
  writeLists(listsSheet, lists);
  await listsSheet.protect(randomBytes(16).toString('hex'), {
    spinCount: LOCK_SPIN_COUNT,
  });
  listsSheet.state = 'veryHidden';

  const out = await workbook.xlsx.writeBuffer();
  return Buffer.from(out);
}

function writeInstructions(sheet: ExcelJS.Worksheet): void {
  sheet.getColumn(1).width = 30;
  sheet.getColumn(2).width = 12;
  sheet.getColumn(3).width = 48;
  sheet.getColumn(4).width = 22;
  sheet.getColumn(5).width = 56;
  sheet.getCell('A1').value = 'How to fill in the employee details';
  sheet.getCell('A1').font = { bold: true, size: 14 };
  const steps = [
    '1. Open the "Employees" sheet. Do not change the column headings.',
    "2. Enter one employee's details in each row. Only Full name and Mobile number are required.",
    '3. The grey row is just an example. You can delete it or leave it as it is.',
    '4. Save the file and upload it from the Employees page.',
  ];
  steps.forEach((text, i) => {
    sheet.getCell(`A${i + 3}`).value = text;
  });
  const headerRow = sheet.getRow(8);
  headerRow.values = [
    'Employee detail',
    'Must fill?',
    'How to enter',
    'Example',
    'Why we need this',
  ];
  headerRow.font = { bold: true };
  IMPORT_COLUMNS.forEach((c, i) => {
    sheet.getRow(9 + i).values = [
      c.header.replace(/ \*$/, ''),
      c.required ? 'Yes' : 'No',
      c.rule,
      c.example,
      c.purpose,
    ];
  });
  sheet.getRow(9 + IMPORT_COLUMNS.length + 1).values = [
    'Limits',
    '',
    `You can add up to ${MAX_ROWS} employees in one file. The file must be 5 MB or smaller.`,
  ];
}

function writeEmployees(
  sheet: ExcelJS.Worksheet,
  lists: ImportLists,
  rows: Record<string, string>[],
  issueColumn: boolean,
): void {
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  // Text format on every column keeps phones, UAN and account numbers intact.
  IMPORT_COLUMNS.forEach((c, i) => {
    const column = sheet.getColumn(i + 1);
    column.width = Math.max(14, Math.min(40, c.header.length + 4));
    column.numFmt = '@';
  });
  const header = sheet.getRow(1);
  header.values = IMPORT_COLUMNS.map((c) => c.header);
  // The error-rows file adds the Issue column last (plan 7 P9). The parser treats it as known, not ignored.
  if (issueColumn)
    header.getCell(IMPORT_COLUMNS.length + 1).value = ISSUE_HEADER;
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  IMPORT_COLUMNS.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: c.required ? HEADER_FILL : OPTIONAL_FILL },
    };
    cell.note = `${c.header.replace(/ \*$/, '')}: ${c.rule}`;
  });

  // The example row is skipped by the parser. Its first cell carries the marker.
  const example = sheet.getRow(2);
  IMPORT_COLUMNS.forEach((c, i) => {
    example.getCell(i + 1).value =
      i === 0 ? `${EXAMPLE_MARKER} — ${c.example}` : c.example;
  });
  example.font = { italic: true, color: { argb: 'FF6B7280' } };
  example.eachCell((cell) => {
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: EXAMPLE_FILL },
    };
  });

  rows.forEach((values, index) => {
    const row = sheet.getRow(3 + index);
    IMPORT_COLUMNS.forEach((c, i) => {
      row.getCell(i + 1).value = values[c.key] ?? '';
    });
    if (issueColumn)
      row.getCell(IMPORT_COLUMNS.length + 1).value = values[ISSUE_HEADER] ?? '';
  });

  // Dropdowns cover the example row and every data row the sheet allows.
  // The Office list is skipped when the company has no offices: an empty
  // range is an invalid validation that Excel reports as corrupt.
  for (let r = 2; r <= LAST_DROPDOWN_ROW; r += 1) {
    sheet.getCell(r, ROLE_COL).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [`'${SHEET_LISTS}'!$A$2:$A$${ROLE_OPTIONS.length + 1}`],
      showErrorMessage: true,
      errorStyle: 'error',
      error: 'Select Employee, Admin or Viewer from the list.',
    };
    if (lists.offices.length > 0) {
      sheet.getCell(r, OFFICE_COL).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: [`'${SHEET_LISTS}'!$B$2:$B$${lists.offices.length + 1}`],
        showErrorMessage: true,
        errorStyle: 'error',
        error: 'Select an office from the list.',
      };
    }
  }
}

function writeLists(sheet: ExcelJS.Worksheet, lists: ImportLists): void {
  sheet.getCell('A1').value = 'Access type';
  ROLE_OPTIONS.forEach((role, i) => {
    sheet.getCell(`A${i + 2}`).value = role;
  });
  sheet.getCell('B1').value = 'Office';
  lists.offices.forEach((name, i) => {
    sheet.getCell(`B${i + 2}`).value = name;
  });
  sheet.getCell('C1').value = 'Work skill';
  lists.skills.forEach((name, i) => {
    sheet.getCell(`C${i + 2}`).value = name;
  });
  sheet.getCell('Z1').value = TEMPLATE_VERSION_TEXT;
}
