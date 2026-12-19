import ExcelJS from 'exceljs';
import {
  IMPORT_COLUMNS,
  SHEET_EMPLOYEES,
  SHEET_LISTS,
  TEMPLATE_VERSION_TEXT,
} from './employee-import.columns';
import { parseEmployeeFile } from './employee-import.parse';

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const HEADERS = IMPORT_COLUMNS.map((c) => c.header);

const valuesRow = (
  values: Partial<Record<string, ExcelJS.CellValue>> = {},
): ExcelJS.CellValue[] => IMPORT_COLUMNS.map((c) => values[c.key] ?? null);

const baseValues = (over: Partial<Record<string, ExcelJS.CellValue>> = {}) =>
  valuesRow({
    fullName: 'Asha Rao',
    mobile: '9111111111',
    ...over,
  });

async function xlsxBuffer(rows: ExcelJS.CellValue[][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const lists = wb.addWorksheet(SHEET_LISTS);
  lists.getCell('Z1').value = TEMPLATE_VERSION_TEXT;
  const sheet = wb.addWorksheet(SHEET_EMPLOYEES);
  sheet.addRow(HEADERS);
  for (const row of rows) sheet.addRow(row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const parseXlsx = (buffer: Buffer) => parseEmployeeFile(buffer, XLSX_MIME);

describe('parseEmployeeFile — cell parsing', () => {
  it('rejects a formula cell Excel never calculated instead of reading it as blank', async () => {
    await expect(
      parseXlsx(
        await xlsxBuffer([
          baseValues({
            designation: { formula: 'A1&B1' } as unknown as ExcelJS.CellValue,
          }),
        ]),
      ),
    ).rejects.toMatchObject({
      code: 'FORMULA_NO_VALUE',
      message:
        'Row 2, Job title: This cell contains an Excel formula. Please enter the actual value instead.',
    });
  });

  it.each([
    ['no result', { sharedFormula: 'A2' }],
    ['null result', { sharedFormula: 'A2', result: null }],
  ])('rejects a shared-formula clone with %s', async (_label, value) => {
    const row = baseValues({
      designation: value as unknown as ExcelJS.CellValue,
    });
    // ExcelJS needs a real master formula above/left of the clone to write it.
    row[0] = { formula: '"Asha Rao"', result: 'Asha Rao' };
    await expect(parseXlsx(await xlsxBuffer([row]))).rejects.toMatchObject({
      code: 'FORMULA_NO_VALUE',
      message:
        'Row 2, Job title: This cell contains an Excel formula. Please enter the actual value instead.',
    });
  });

  it('reads a formula cell that has a cached result', async () => {
    const parsed = await parseXlsx(
      await xlsxBuffer([
        baseValues({
          designation: {
            formula: '"Tech"',
            result: 'Tech',
          } as unknown as ExcelJS.CellValue,
        }),
      ]),
    );
    expect(parsed.rows[0].values.designation).toBe('Tech');
  });

  it('normalises date cells and ISO date text to DD/MM/YYYY, keeping two-digit years as typed', async () => {
    const parsed = await parseXlsx(
      await xlsxBuffer([
        baseValues({
          dateOfJoining: new Date(Date.UTC(2026, 0, 5)),
          dateOfBirth: '1995-03-20',
        }),
        baseValues({ dateOfJoining: '5/1/95' }),
        baseValues({ dateOfJoining: 'not a date' }),
      ]),
    );
    expect(parsed.rows[0].values.dateOfJoining).toBe('05/01/2026');
    expect(parsed.rows[0].values.dateOfBirth).toBe('20/03/1995');
    expect(parsed.rows[1].values.dateOfJoining).toBe('5/1/95');
    expect(parsed.rows[2].values.dateOfJoining).toBe('not a date');
  });

  it('flags numeric cells only for keep-as-text columns other than mobile', async () => {
    const parsed = await parseXlsx(
      await xlsxBuffer([
        baseValues({
          mobile: 9111111111,
          bankAccount: 1234567890,
          designation: 42,
          employeeCode: 101,
        }),
      ]),
    );
    expect(parsed.rows[0].numericColumns).toEqual([
      'employeeCode',
      'bankAccount',
    ]);
    expect(parsed.rows[0].values.mobile).toBe('9111111111');
    expect(parsed.rows[0].values.designation).toBe('42');
  });

  it('strips one formula-escape apostrophe on read but keeps a lone user apostrophe', async () => {
    const parsed = await parseXlsx(
      await xlsxBuffer([
        baseValues({ designation: "'=SUM(A1)", department: "'hello" }),
      ]),
    );
    expect(parsed.rows[0].values.designation).toBe('=SUM(A1)');
    expect(parsed.rows[0].values.department).toBe("'hello");
  });
});
