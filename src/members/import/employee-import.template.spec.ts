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
import {
  buildImportWorkbook,
  EMPLOYEE_TEMPLATE_FILENAME,
  EMPLOYEE_TEMPLATE_MIME,
  type ImportLists,
} from './employee-import.template';
import { parseEmployeeFile } from './employee-import.parse';

const LISTS: ImportLists = {
  offices: ['Head Office', 'Branch'],
  skills: ['AC Service', 'Electrician'],
};

async function load(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0]);
  return wb;
}

const indexOf = (key: string) =>
  IMPORT_COLUMNS.findIndex((c) => c.key === key) + 1;

describe('buildImportWorkbook (employee import template)', () => {
  it('exports the canonical template file name and MIME', () => {
    expect(EMPLOYEE_TEMPLATE_FILENAME).toBe('fenzit-employees-template.xlsx');
    expect(EMPLOYEE_TEMPLATE_MIME).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
  });

  it('builds Instructions, Employees and a hidden Lists sheet with the version cell', async () => {
    const wb = await load(await buildImportWorkbook(LISTS));
    expect(wb.worksheets.map((s) => s.name)).toEqual([
      SHEET_INSTRUCTIONS,
      SHEET_EMPLOYEES,
      SHEET_LISTS,
    ]);
    expect(wb.creator).toBe('Fenzit');

    const lists = wb.getWorksheet(SHEET_LISTS)!;
    expect(lists.state).toBe('veryHidden');
    expect(lists.sheetProtection?.sheet).toBe(true);
    expect(lists.getCell('Z1').value).toBe(TEMPLATE_VERSION_TEXT);
    expect(lists.getCell('A1').value).toBe('Access type');
    ROLE_OPTIONS.forEach((role, i) => {
      expect(lists.getCell(`A${i + 2}`).value).toBe(role);
    });
    expect(lists.getCell('B1').value).toBe('Office');
    expect(lists.getCell('B2').value).toBe('Head Office');
    expect(lists.getCell('B3').value).toBe('Branch');
    expect(lists.getCell('C1').value).toBe('Work skill');
    expect(lists.getCell('C2').value).toBe('AC Service');
    expect(lists.getCell('C3').value).toBe('Electrician');
  });

  it('locks the Lists sheet with a fresh random password hash per workbook', async () => {
    const [first, second] = await Promise.all([
      load(await buildImportWorkbook(LISTS)),
      load(await buildImportWorkbook(LISTS)),
    ]);
    const a = first.getWorksheet(SHEET_LISTS)!.sheetProtection;
    const b = second.getWorksheet(SHEET_LISTS)!.sheetProtection;
    expect(a).toMatchObject({
      sheet: true,
      algorithmName: 'SHA-512',
      spinCount: 1000,
    });
    expect(typeof a.hashValue).toBe('string');
    expect(typeof a.saltValue).toBe('string');
    expect(a.hashValue).not.toBe(b.hashValue);
    expect(a.saltValue).not.toBe(b.saltValue);
  });

  it('writes the instructions sheet with each column rule and the upload limits', async () => {
    const wb = await load(await buildImportWorkbook(LISTS));
    const sheet = wb.getWorksheet(SHEET_INSTRUCTIONS)!;
    expect(sheet.getCell('A1').value).toBe(
      'How to fill in the employee details',
    );
    expect(sheet.getCell('A3').value).toContain('Open the "Employees" sheet');
    expect(sheet.getCell('A8').value).toBe('Employee detail');
    expect(sheet.getCell('E8').value).toBe('Why we need this');
    IMPORT_COLUMNS.forEach((c, i) => {
      const row = 9 + i;
      expect(sheet.getCell(`A${row}`).value).toBe(c.header.replace(/ \*$/, ''));
      expect(sheet.getCell(`B${row}`).value).toBe(c.required ? 'Yes' : 'No');
      expect(sheet.getCell(`D${row}`).value).toBe(c.example);
    });
    const limitsRow = sheet.getRow(9 + IMPORT_COLUMNS.length + 1);
    expect(limitsRow.getCell(1).value).toBe('Limits');
    expect(limitsRow.getCell(3).value).toBe(
      `You can add up to ${MAX_ROWS} employees in one file. The file must be 5 MB or smaller.`,
    );
  });

  it('writes the header row, greyed example row, and text-formatted columns', async () => {
    const wb = await load(await buildImportWorkbook(LISTS));
    const sheet = wb.getWorksheet(SHEET_EMPLOYEES)!;
    IMPORT_COLUMNS.forEach((c, i) => {
      expect(sheet.getCell(1, i + 1).value).toBe(c.header);
    });
    expect(sheet.getCell(2, 1).value).toBe(
      `${EXAMPLE_MARKER} — ${IMPORT_COLUMNS[0].example}`,
    );
    expect(String(sheet.getCell(2, 1).value)).toContain(EXAMPLE_MARKER);
    expect(sheet.getCell(2, 2).value).toBe('9876543210');
    expect(sheet.getCell(1, 1).fill).toMatchObject({
      fgColor: { argb: 'FF2148DD' },
    });
    expect(sheet.getCell(1, indexOf('role')).fill).toMatchObject({
      fgColor: { argb: 'FF5B6170' },
    });
    expect(sheet.getCell(2, 1).fill).toMatchObject({
      fgColor: { argb: 'FFEFEFEF' },
    });
    expect(sheet.getCell(2, 1).font).toMatchObject({ italic: true });
    IMPORT_COLUMNS.forEach((c, i) => {
      expect(sheet.getColumn(i + 1).numFmt).toBe('@');
      expect(sheet.getColumn(i + 1).width).toBeGreaterThanOrEqual(14);
    });
    expect(sheet.getCell(1, 1).note).toBe(
      `Full name: ${IMPORT_COLUMNS[0].rule}`,
    );
    expect(sheet.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
  });

  it('adds an Issue column only when building the error-rows file', async () => {
    const plain = await load(await buildImportWorkbook(LISTS));
    const plainSheet = plain.getWorksheet(SHEET_EMPLOYEES)!;
    expect(plainSheet.getCell(1, IMPORT_COLUMNS.length + 1).value).toBeNull();

    const withIssue = await load(
      await buildImportWorkbook(
        LISTS,
        [
          {
            fullName: 'Asha',
            mobile: '9111111111',
            [ISSUE_HEADER]: 'Fix mobile',
          },
        ],
        {
          issueColumn: true,
        },
      ),
    );
    const sheet = withIssue.getWorksheet(SHEET_EMPLOYEES)!;
    expect(sheet.getCell(1, IMPORT_COLUMNS.length + 1).value).toBe(
      ISSUE_HEADER,
    );
    expect(sheet.getCell(3, 1).value).toBe('Asha');
    expect(sheet.getCell(3, 2).value).toBe('9111111111');
    expect(sheet.getCell(3, IMPORT_COLUMNS.length + 1).value).toBe(
      'Fix mobile',
    );
  });

  it('pre-fills rows from row 3 with blanks for missing catalogue keys', async () => {
    const wb = await load(
      await buildImportWorkbook(LISTS, [
        { fullName: 'Asha Rao', mobile: '9111111111', designation: 'Tech' },
        { fullName: 'Ravi', mobile: '9222222222' },
      ]),
    );
    const sheet = wb.getWorksheet(SHEET_EMPLOYEES)!;
    expect(sheet.getCell(3, 1).value).toBe('Asha Rao');
    expect(sheet.getCell(3, 2).value).toBe('9111111111');
    expect(sheet.getCell(3, indexOf('designation')).value).toBe('Tech');
    expect(sheet.getCell(3, indexOf('department')).value).toBe('');
    expect(sheet.getCell(4, 1).value).toBe('Ravi');
  });

  it('adds role and office dropdowns from the example row to the last allowed row', async () => {
    const wb = await load(await buildImportWorkbook(LISTS));
    const sheet = wb.getWorksheet(SHEET_EMPLOYEES)!;
    const roleCell = sheet.getCell(2, indexOf('role'));
    expect(roleCell.dataValidation).toMatchObject({
      type: 'list',
      allowBlank: true,
      formulae: [`'${SHEET_LISTS}'!$A$2:$A$${ROLE_OPTIONS.length + 1}`],
      error: 'Select Employee, Admin or Viewer from the list.',
    });
    const officeCell = sheet.getCell(2, indexOf('office'));
    expect(officeCell.dataValidation).toMatchObject({
      type: 'list',
      formulae: [`'${SHEET_LISTS}'!$B$2:$B$${LISTS.offices.length + 1}`],
      error: 'Select an office from the list.',
    });
    expect(
      sheet.getCell(MAX_ROWS + 2, indexOf('role')).dataValidation,
    ).toMatchObject({ type: 'list' });
    expect(
      sheet.getCell(MAX_ROWS + 2, indexOf('office')).dataValidation,
    ).toMatchObject({ type: 'list' });
  });

  it('skips the office dropdown when the company has no offices (empty range is corrupt in Excel)', async () => {
    const wb = await load(
      await buildImportWorkbook({ offices: [], skills: [] }),
    );
    const sheet = wb.getWorksheet(SHEET_EMPLOYEES)!;
    expect(sheet.getCell(2, indexOf('role')).dataValidation).toMatchObject({
      type: 'list',
    });
    expect(sheet.getCell(2, indexOf('office')).dataValidation).toBeUndefined();
    expect(
      sheet.getCell(MAX_ROWS + 2, indexOf('office')).dataValidation,
    ).toBeUndefined();
  });

  it('round-trips: the generated template parses as a valid current file with no rows', async () => {
    const file = await buildImportWorkbook(LISTS);
    await expect(
      parseEmployeeFile(file, EMPLOYEE_TEMPLATE_MIME),
    ).rejects.toMatchObject({
      code: 'NO_ROWS',
    });
  });

  it('round-trips: rows written into the template parse back with the same values', async () => {
    const file = await buildImportWorkbook(LISTS, [
      {
        fullName: 'Asha Rao',
        mobile: '9111111111',
        role: 'Admin',
        office: 'Head Office',
        bankAccount: '001234567890',
      },
    ]);
    const parsed = await parseEmployeeFile(file, EMPLOYEE_TEMPLATE_MIME);
    expect(parsed.ignoredColumns).toEqual([]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({
      rowNumber: 3,
      values: {
        fullName: 'Asha Rao',
        mobile: '9111111111',
        role: 'Admin',
        office: 'Head Office',
        bankAccount: '001234567890',
      },
      numericColumns: [],
    });
  });
});
