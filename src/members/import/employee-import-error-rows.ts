import { IMPORT_COLUMNS, ISSUE_HEADER } from './employee-import.columns';
import { escapeFormula } from '../../common/spreadsheet/formula-escape';
import {
  buildImportWorkbook,
  type ImportLists,
} from './employee-import.template';
import type { ImportRowDto } from './dto/validate-import.dto';
import type { ValidationOutput } from './employee-import.validate';
import { dtoToParsedRows } from './employee-import.rows';

export const ERROR_ROWS_ISSUE_HEADER = ISSUE_HEADER;
export const ERROR_ROWS_FILENAME = 'fenzit-employees-error-rows.xlsx';

/** Cells of the error rows, escaped for a spreadsheet: a leading ' blocks a formula. */
function escapeRow(values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = escapeFormula(value);
  }
  return out;
}

/**
 * Builds the error-rows file (plan 7 P8, P9): the same catalogue, Lists sheet
 * and version cell as the template, so it uploads back as-is. Only rows that
 * still have an error are written, each with its Issue text in the last column.
 * The server re-validates the rows itself; the client's `results` is not trusted.
 */
export function errorRowsValues(
  rows: ImportRowDto[],
  output: ValidationOutput,
): Record<string, string>[] {
  const parsed = dtoToParsedRows(rows);
  const errorRows = new Set(
    output.results.filter((r) => r.status === 'error').map((r) => r.rowNumber),
  );
  const issueByRow = new Map(
    output.results.map((r) => [
      r.rowNumber,
      r.issues
        .filter((i) => i.level === 'error')
        .map((i) => i.message)
        .join(' '),
    ]),
  );
  return parsed
    .filter((r) => errorRows.has(r.rowNumber))
    .map((r) => {
      const values: Record<string, string> = {};
      for (const c of IMPORT_COLUMNS) values[c.key] = r.values[c.key] ?? '';
      values[ERROR_ROWS_ISSUE_HEADER] = issueByRow.get(r.rowNumber) ?? '';
      return escapeRow(values);
    });
}

/** The error-rows workbook: template catalogue plus the Issue column. */
export async function buildErrorRowsWorkbook(
  lists: ImportLists,
  rows: Record<string, string>[],
): Promise<Buffer> {
  return buildImportWorkbook(lists, rows, { issueColumn: true });
}
