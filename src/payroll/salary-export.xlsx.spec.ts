import ExcelJS from 'exceljs';
import type { ExportSheet } from './salary-export';
import { salaryExportXlsx } from './salary-export.xlsx';

/**
 * The salary export's workbook bytes: table sheets freeze their header row,
 * filter the used range, bold header with the house fill, and size columns
 * from the widest cell capped at 48; Summary stays unfrozen with bold labels
 * and fixed widths; money/day formats land on the declared columns/rows.
 */
async function readBack(buffer: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as never);
  return wb;
}

const sheets: ExportSheet[] = [
  {
    name: 'Summary',
    rows: [
      ['Month', 'October 2026'],
      ['Gross earnings', 30000],
      ['Run summary', 'not stored for this month'],
    ],
    moneyRows: [1],
  },
  {
    name: 'Salary Slips',
    rows: [
      ['Slip No', 'Employee', 'Gross', 'Paid Days', 'Warning', 'Ref'],
      ['PS-1', null, 30000, '30', true, 1234567890123],
      ['PS-2', 'Ravi', 1234.5, 27.5, { nested: 'not text' }, null],
    ],
    moneyCols: [2],
    dayCols: [3],
  },
  {
    name: 'Empty',
    rows: [],
  },
];

describe('salaryExportXlsx', () => {
  it('writes every sheet in order with a real xlsx buffer', async () => {
    const buffer = await salaryExportXlsx(sheets);
    expect(buffer.subarray(0, 2).toString('latin1')).toBe('PK');
    const wb = await readBack(buffer);
    expect(wb.creator).toBe('Fenzit');
    expect(wb.worksheets.map((ws) => ws.name)).toEqual([
      'Summary',
      'Salary Slips',
      'Empty',
    ]);
  });

  it('keeps Summary unfrozen, bold-label, fixed-width and with money-row formats', async () => {
    const wb = await readBack(await salaryExportXlsx(sheets));
    const ws = wb.getWorksheet('Summary')!;
    expect(ws.views ?? []).toEqual([]);
    expect(ws.getCell('A1').font?.bold).toBe(true);
    expect(ws.getColumn(1).width).toBe(26);
    expect(ws.getColumn(2).width).toBe(32);
    expect(ws.getCell('B2').numFmt).toBe('#,##0.00');
    expect(ws.getCell('A2').numFmt).not.toBe('#,##0.00');
    expect(ws.autoFilter).toBeUndefined();
  });

  it('freezes the header, filters the used range and styles the header on a table sheet', async () => {
    const wb = await readBack(await salaryExportXlsx(sheets));
    const ws = wb.getWorksheet('Salary Slips')!;
    expect(ws.views).toEqual([
      expect.objectContaining({ state: 'frozen', ySplit: 1 }),
    ]);
    expect(ws.getRow(1).font?.bold).toBe(true);
    expect(ws.getRow(1).fill).toMatchObject({
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFF1F5F9' },
    });
    expect(ws.autoFilter).toBe('A1:F3');
  });

  it('applies money and day formats to the declared columns', async () => {
    const wb = await readBack(await salaryExportXlsx(sheets));
    const ws = wb.getWorksheet('Salary Slips')!;
    expect(ws.getColumn(3).numFmt).toBe('#,##0.00');
    expect(ws.getColumn(4).numFmt).toBe('0.##');
    expect(ws.getColumn(2).numFmt).toBeUndefined();
  });

  it('sizes columns from the widest string, number or boolean cell, capped at 48', async () => {
    const wb = await readBack(await salaryExportXlsx(sheets));
    const ws = wb.getWorksheet('Salary Slips')!;
    // Longest in col A is 'Slip No' (7) + 2 = 9, raised to the 12 floor.
    expect(ws.getColumn(1).width).toBe(12);
    // 'Employee' (8) + 2 = 10 -> still 12 floor.
    expect(ws.getColumn(2).width).toBe(12);
    // Number/boolean cells stringify; null becomes '' so only header counts.
    expect(ws.getColumn(5).width).toBe(12);
    // A 13-digit number stringifies to length 13 + 2 padding = 15, above the
    // 12-char floor.
    expect(ws.getColumn(6).width).toBe(15);
    const wide = await salaryExportXlsx([
      {
        name: 'Wide',
        rows: [['h'.repeat(80), 'short']],
      },
    ]);
    const wideWs = (await readBack(wide)).getWorksheet('Wide')!;
    expect(wideWs.getColumn(1).width).toBe(48);
    expect(wideWs.getColumn(2).width).toBe(12);
  });

  it('writes an empty table sheet with zero rows and a one-cell filter range', async () => {
    const wb = await readBack(await salaryExportXlsx(sheets));
    const ws = wb.getWorksheet('Empty')!;
    expect(ws.rowCount).toBe(0);
    expect(ws.autoFilter).toBe('A1:A1');
  });

  it('writes Summary money cells as numbers and leaves unknown cells blank', async () => {
    const wb = await readBack(await salaryExportXlsx(sheets));
    const ws = wb.getWorksheet('Summary')!;
    expect(ws.getCell('B2').value).toBe(30000);
    expect(ws.getCell('B3').value).toBe('not stored for this month');
  });
});
