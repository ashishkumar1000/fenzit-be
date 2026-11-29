import { IMPORT_COLUMNS } from './employee-import.columns';
import { cleanMobile } from './employee-import.fields';
import type { ParsedRow } from './employee-import.parse';
import type { ImportRowDto } from './dto/validate-import.dto';

/** Browser rows (text cells only) in the parser's row shape. */
export function dtoToParsedRows(rows: ImportRowDto[]): ParsedRow[] {
  return rows.map((r) => {
    const values: ParsedRow['values'] = {};
    for (const c of IMPORT_COLUMNS) {
      const v = (r as unknown as Record<string, unknown>)[c.key];
      if (typeof v === 'string') values[c.key] = v;
    }
    return { rowNumber: r.rowNumber, values, numericColumns: [] };
  });
}

/** The 10-digit mobiles in the file, for the snapshot's phone lookup. */
export function phonesOf(rows: ParsedRow[]): string[] {
  const phones = rows.map((r) => cleanMobile(r.values.mobile ?? ''));
  return [...new Set(phones.filter((p): p is string => p !== null))];
}
