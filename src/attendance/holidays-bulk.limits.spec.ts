import ExcelJS from 'exceljs';
import { HOLIDAY_DESCRIPTION_MAX, HOLIDAY_NAME_MAX } from './dto/holiday.dto';
import { HolidayBulkParseError, parseHolidayWorkbook } from './holidays-bulk';

/**
 * Bulk-holiday parser limits (holidays-bulk.ts): 501 rows trigger exactly
 * one sheet cap error naming the 500-holiday limit, and the name/description
 * ceilings admit the exact maximum while rejecting max + 1.
 */

const MAX_BULK_ROWS = 500;

async function sheetBuffer(rows: ExcelJS.CellValue[][]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Holidays');
  sheet.addRow([
    'Date',
    'Holiday Name',
    'Description (optional)',
    'Offices (optional)',
  ]);
  for (const row of rows) sheet.addRow(row);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function dateAt(offset: number): string {
  const date = new Date(Date.UTC(2030, 0, 1 + offset));
  return date.toISOString().slice(0, 10);
}

async function parseError(file: Buffer): Promise<HolidayBulkParseError> {
  const err = await parseHolidayWorkbook(file).catch(
    (e: unknown) => e as HolidayBulkParseError,
  );
  expect(err).toBeInstanceOf(HolidayBulkParseError);
  return err;
}

describe('parseHolidayWorkbook limits', () => {
  it('reports exactly one cap error naming the 500-holiday limit for 501 rows', async () => {
    const rows: ExcelJS.CellValue[][] = Array.from(
      { length: MAX_BULK_ROWS + 1 },
      (_, i) => [dateAt(i), `Holiday ${i + 1}`, null, null],
    );
    const err = await parseError(await sheetBuffer(rows));
    expect(err.errors).toHaveLength(1);
    expect(err.errors[0].message).toContain(
      `more than ${MAX_BULK_ROWS} holidays`,
    );
    expect(err.errors[0].message).toContain('second sheet');
  });

  it('accepts a name at the exact max and rejects max + 1', async () => {
    const acceptedName = 'n'.repeat(HOLIDAY_NAME_MAX);
    const accepted = await parseHolidayWorkbook(
      await sheetBuffer([['2030-03-01', acceptedName, null, null]]),
    );
    expect(accepted[0].name).toBe(acceptedName);

    const tooLong = 'n'.repeat(HOLIDAY_NAME_MAX + 1);
    const err = await parseError(
      await sheetBuffer([['2030-03-01', tooLong, null, null]]),
    );
    expect(err.errors).toHaveLength(1);
    expect(err.errors[0].message).toContain(`over ${HOLIDAY_NAME_MAX} letters`);
  });

  it('accepts a description at the exact max and rejects max + 1', async () => {
    const acceptedDescription = 'd'.repeat(HOLIDAY_DESCRIPTION_MAX);
    const accepted = await parseHolidayWorkbook(
      await sheetBuffer([
        ['2030-03-02', 'Founders Day', acceptedDescription, null],
      ]),
    );
    expect(accepted[0].description).toBe(acceptedDescription);

    const tooLong = 'd'.repeat(HOLIDAY_DESCRIPTION_MAX + 1);
    const err = await parseError(
      await sheetBuffer([['2030-03-02', 'Founders Day', tooLong, null]]),
    );
    expect(err.errors).toHaveLength(1);
    expect(err.errors[0].message).toContain(
      `over ${HOLIDAY_DESCRIPTION_MAX} letters`,
    );
  });
});
