import { IMPORT_COLUMNS, type ImportColumn } from './employee-import.columns';
import { cleanMobile } from './employee-import.fields';
import type { ParsedRow } from './employee-import.parse';
import type { ImportRowDto } from './dto/validate-import.dto';

const CATALOGUE_KEYS = new Set<string>(IMPORT_COLUMNS.map((c) => c.key));

/**
 * Browser rows (text cells only) in the parser's row shape. A cell that was a
 * number in the sheet keeps that verdict: the browser echoes `numericColumns`
 * from the parse, so a re-check, the error-rows file and the commit all reach
 * the same conclusion as the first review.
 */
export function dtoToParsedRows(rows: ImportRowDto[]): ParsedRow[] {
  return rows.map((r) => {
    const values: ParsedRow['values'] = {};
    for (const c of IMPORT_COLUMNS) {
      const v = (r as unknown as Record<string, unknown>)[c.key];
      if (typeof v === 'string') values[c.key] = v;
    }
    const numericColumns = (r.numericColumns ?? []).filter(
      (key): key is ImportColumn['key'] => CATALOGUE_KEYS.has(key),
    );
    return { rowNumber: r.rowNumber, values, numericColumns };
  });
}

/** The 10-digit mobiles in the file, for the snapshot's phone lookup. */
export function phonesOf(rows: ParsedRow[]): string[] {
  const phones = rows.map((r) => cleanMobile(r.values.mobile ?? ''));
  return [...new Set(phones.filter((p): p is string => p !== null))];
}
