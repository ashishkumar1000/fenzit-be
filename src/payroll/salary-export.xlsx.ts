import ExcelJS from 'exceljs';
import type { ExportSheet } from './salary-export';

/**
 * The workbook bytes for the salary export's sheets. Table sheets freeze
 * their header, filter their rows and size their columns; money and day
 * columns carry their own format. Summary sheets get a bold label column
 * and no filter. Kept apart from the pure assembly so the sheet rules are
 * read without the ExcelJS mechanics around them.
 */

const HEADER_FILL = 'FFF1F5F9';

const widthText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
};

export async function salaryExportXlsx(sheets: ExportSheet[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Fenzit';
  for (const sheet of sheets) {
    const summary = sheet.name === 'Summary';
    const worksheet = workbook.addWorksheet(sheet.name, {
      views: summary ? [] : [{ state: 'frozen', ySplit: 1 }],
    });
    for (const row of sheet.rows) worksheet.addRow(row);
    const width = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
    for (let index = 0; index < width; index += 1) {
      const column = worksheet.getColumn(index + 1);
      if (summary) {
        column.width = index === 0 ? 26 : 32;
      } else {
        // No spread: one Map of 200k rows would overflow the argument stack.
        const longest = sheet.rows.reduce(
          (max, row) => Math.max(max, widthText(row[index]).length + 2),
          12,
        );
        column.width = Math.min(48, longest);
      }
    }
    for (const index of sheet.moneyCols ?? []) {
      worksheet.getColumn(index + 1).numFmt = '#,##0.00';
    }
    for (const index of sheet.dayCols ?? []) {
      worksheet.getColumn(index + 1).numFmt = '0.##';
    }
    for (const index of sheet.moneyRows ?? []) {
      worksheet.getCell(index + 1, 2).numFmt = '#,##0.00';
    }
    if (summary) {
      worksheet.getColumn(1).font = { bold: true };
    } else {
      const header = worksheet.getRow(1);
      header.font = { bold: true };
      header.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: HEADER_FILL },
      };
      worksheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: {
          row: Math.max(1, sheet.rows.length),
          column: Math.max(1, width),
        },
      };
    }
  }
  const out = await workbook.xlsx.writeBuffer();
  return Buffer.from(out);
}
