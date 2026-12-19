import ExcelJS from 'exceljs';
import {
  EXAMPLE_MARKER,
  IMPORT_COLUMNS,
  ISSUE_HEADER,
  MAX_BYTES,
  MAX_CELL_CHARS,
  MAX_ROWS,
  SHEET_EMPLOYEES,
  SHEET_LISTS,
  TEMPLATE_VERSION_TEXT,
} from './employee-import.columns';
import { ImportFileError, parseEmployeeFile } from './employee-import.parse';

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

async function xlsxBuffer(
  rows: (ExcelJS.CellValue[] | null)[],
  options: { headers?: string[]; lists?: boolean } = {},
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  if (options.lists !== false) {
    const lists = wb.addWorksheet(SHEET_LISTS);
    lists.getCell('Z1').value = TEMPLATE_VERSION_TEXT;
  }
  const sheet = wb.addWorksheet(SHEET_EMPLOYEES);
  sheet.addRow(options.headers ?? HEADERS);
  for (const row of rows) sheet.addRow(row ?? []);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const parseXlsx = (buffer: Buffer) => parseEmployeeFile(buffer, XLSX_MIME);

describe('parseEmployeeFile (xlsx)', () => {
  it('reads data rows keyed by catalogue key with the original row number', async () => {
    const parsed = await parseXlsx(
      await xlsxBuffer([
        baseValues({ role: 'Admin', bankAccount: '001234567890' }),
        null,
        valuesRow({ fullName: 'Ravi', mobile: '9222222222' }),
      ]),
    );
    expect(parsed.ignoredColumns).toEqual([]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({
      rowNumber: 2,
      values: {
        fullName: 'Asha Rao',
        mobile: '9111111111',
        role: 'Admin',
        bankAccount: '001234567890',
      },
      numericColumns: [],
    });
    expect(parsed.rows[1].rowNumber).toBe(4);
    expect(parsed.rows[1].values.fullName).toBe('Ravi');
  });

  it('skips blank, whitespace-only and greyed example rows', async () => {
    const parsed = await parseXlsx(
      await xlsxBuffer([
        valuesRow({
          fullName: `${EXAMPLE_MARKER} — Amit`,
          mobile: '9876543210',
        }),
        valuesRow({ fullName: '   ' }),
        baseValues(),
      ]),
    );
    expect(parsed.rows.map((r) => r.rowNumber)).toEqual([4]);
  });

  it('reports unknown header texts as ignored, but not Issue columns or blanks', async () => {
    const parsed = await parseXlsx(
      await xlsxBuffer([baseValues()], {
        headers: [...HEADERS, 'Favourite colour', '', 'Issue', ISSUE_HEADER],
      }),
    );
    expect(parsed.ignoredColumns).toEqual(['Favourite colour']);
  });

  it('rejects a file missing a required header and names that column', async () => {
    const withoutMobile = HEADERS.filter((h) => !h.startsWith('Mobile'));
    await expect(
      parseXlsx(await xlsxBuffer([], { headers: withoutMobile })),
    ).rejects.toMatchObject({
      code: 'MISSING_HEADER',
      message:
        "The column 'Mobile number' is missing. Please use the Excel template provided here.",
    });

    const withoutName = HEADERS.filter((h) => !h.startsWith('Full'));
    await expect(
      parseXlsx(await xlsxBuffer([], { headers: withoutName })),
    ).rejects.toMatchObject({
      code: 'MISSING_HEADER',
      message:
        "The column 'Full name' is missing. Please use the Excel template provided here.",
    });
  });

  it('rejects a file larger than 5 MB before reading it', async () => {
    const oversized = Buffer.alloc(MAX_BYTES + 1);
    await expect(parseXlsx(oversized)).rejects.toMatchObject({
      code: 'TOO_BIG',
      message: 'This file is too large. Please keep it under 5 MB.',
    });
  });

  it('rejects a malformed/empty file as unreadable', async () => {
    for (const buffer of [Buffer.alloc(0), Buffer.from('not an xlsx file')]) {
      await expect(parseXlsx(buffer)).rejects.toMatchObject({
        code: 'UNREADABLE',
        message:
          'We could not open this file. Please upload the Excel template or a CSV file.',
      });
    }
  });

  it('turns a zip-guard unreadable error into UNREADABLE', async () => {
    const buffer = Buffer.alloc(22);
    buffer.writeUInt32LE(0x06054b50, 0);
    buffer.writeUInt16LE(1, 10);
    buffer.writeUInt32LE(0, 16);
    await expect(parseXlsx(buffer)).rejects.toMatchObject({
      code: 'UNREADABLE',
    });
  });

  it('maps a zip bomb (too many entries) to TOO_BIG with the employee limit copy', async () => {
    const buffer = Buffer.alloc(22);
    buffer.writeUInt32LE(0x06054b50, 0);
    buffer.writeUInt16LE(301, 10);
    await expect(parseXlsx(buffer)).rejects.toMatchObject({
      code: 'TOO_BIG',
      message:
        'This file has too many employees. You can add a maximum of 500 employees at a time.',
    });
  });

  it('rejects a file with no employee rows', async () => {
    await expect(parseXlsx(await xlsxBuffer([]))).rejects.toMatchObject({
      code: 'NO_ROWS',
      message: 'No employee details found in this file.',
    });
    await expect(
      parseXlsx(await xlsxBuffer([null, valuesRow({ fullName: '  ' })])),
    ).rejects.toMatchObject({ code: 'NO_ROWS' });
  });

  it('accepts exactly 500 rows and rejects 501 rows', async () => {
    const rows = Array.from({ length: MAX_ROWS }, (_, i) =>
      baseValues({ fullName: `Person ${i + 1}`, mobile: '9111111111' }),
    );
    const ok = await parseXlsx(await xlsxBuffer(rows));
    expect(ok.rows).toHaveLength(MAX_ROWS);

    await expect(
      parseXlsx(
        await xlsxBuffer([
          ...rows,
          baseValues({ fullName: 'Person 501', mobile: '9111111111' }),
        ]),
      ),
    ).rejects.toMatchObject({
      code: 'TOO_MANY_ROWS',
      message: `This file has more than ${MAX_ROWS} employees. Please upload up to ${MAX_ROWS} employees at a time.`,
    });
  });

  it('does not count blank rows below the 500th employee', async () => {
    const rows = Array.from({ length: MAX_ROWS }, (_, i) =>
      baseValues({ fullName: `Person ${i + 1}`, mobile: '9111111111' }),
    );
    const parsed = await parseXlsx(
      await xlsxBuffer([...rows, null, null, null]),
    );
    expect(parsed.rows).toHaveLength(MAX_ROWS);
  });

  it('rejects a cell longer than 1000 characters and accepts exactly 1000', async () => {
    const ok = await parseXlsx(
      await xlsxBuffer([
        baseValues({ designation: 'x'.repeat(MAX_CELL_CHARS) }),
      ]),
    );
    expect(ok.rows).toHaveLength(1);

    await expect(
      parseXlsx(
        await xlsxBuffer([
          baseValues(),
          baseValues({ designation: 'x'.repeat(MAX_CELL_CHARS + 1) }),
        ]),
      ),
    ).rejects.toMatchObject({
      code: 'CELL_TOO_LONG',
      message: `Row 3, Job title: The value is too long. Please enter no more than ${MAX_CELL_CHARS} characters.`,
    });
  });

  it('exposes a stable error code, message and name', () => {
    const err = new ImportFileError(
      'NO_ROWS',
      'No employee details found in this file.',
    );
    expect(err.name).toBe('ImportFileError');
    expect(err.code).toBe('NO_ROWS');
    expect(err.message).toBe('No employee details found in this file.');
  });
});
