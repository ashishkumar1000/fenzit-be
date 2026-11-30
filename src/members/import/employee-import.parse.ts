import ExcelJS from 'exceljs';
import { Readable } from 'stream';
import { cellText, readDateCell } from '../../common/spreadsheet/cell-read';
import { unescapeFormula } from '../../common/spreadsheet/formula-escape';
import {
  ZipGuardError,
  assertZipWithinLimit,
} from '../../common/spreadsheet/zip-guard';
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
  type ImportColumn,
} from './employee-import.columns';
import { hasTwoDigitYear } from './employee-import.fields';

/**
 * Most bytes the xlsx zip may inflate to before ExcelJS loads it (plan 4 P1).
 * A full 500-row template inflates to about 1 MB; this blocks a zip bomb.
 */
const MAX_INFLATED_BYTES = 20 * 1024 * 1024;

export type ImportFileErrorCode =
  | 'UNREADABLE'
  | 'TOO_BIG'
  | 'NO_ROWS'
  | 'TOO_MANY_ROWS'
  | 'MISSING_HEADER'
  | 'OLD_TEMPLATE'
  | 'CELL_TOO_LONG'
  | 'FORMULA_NO_VALUE';

/** A file-level rejection. `code` is stable; `message` is the plain-English copy. */
export class ImportFileError extends Error {
  constructor(
    readonly code: ImportFileErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ImportFileError';
  }
}

/** One data row read from the file, keyed by catalogue key. */
export interface ParsedRow {
  /** The original sheet row: the stable id every later step uses. */
  rowNumber: number;
  values: Partial<Record<ImportColumn['key'], string>>;
  /** Catalogue keys whose cell held a number where text was required. */
  numericColumns: ImportColumn['key'][];
}

export interface ParseResult {
  rows: ParsedRow[];
  /** Header texts the file had that the catalogue does not know. */
  ignoredColumns: string[];
}

const UNREADABLE_MESSAGE =
  'We could not open this file. Please upload the Excel template or a CSV file.';

/**
 * Reads the uploaded file (xlsx or CSV) into rows. Size, structure and the
 * template version are checked here; the business rules (mobile, dates,
 * roles, codes) live in the validator.
 */
export async function parseEmployeeFile(
  buffer: Buffer,
  contentType: string,
): Promise<ParseResult> {
  if (buffer.byteLength > MAX_BYTES) {
    throw new ImportFileError(
      'TOO_BIG',
      'This file is too large. Please keep it under 5 MB.',
    );
  }
  const isCsv = contentType.startsWith('text/csv');
  const workbook = new ExcelJS.Workbook();
  try {
    if (isCsv) {
      // Raw strings only (plan 4 P2): the default turns "0987…" into a number.
      await workbook.csv.read(Readable.from(buffer), {
        map: (value: string) => value,
        dateFormats: [],
      });
    } else {
      assertZipWithinLimit(buffer, MAX_INFLATED_BYTES);
      await workbook.xlsx.load(
        buffer as unknown as Parameters<typeof workbook.xlsx.load>[0],
      );
    }
  } catch (err) {
    if (err instanceof ZipGuardError && err.reason === 'too_much_data') {
      throw new ImportFileError(
        'TOO_BIG',
        'This file has too many employees. You can add a maximum of 500 employees at a time.',
      );
    }
    throw new ImportFileError('UNREADABLE', UNREADABLE_MESSAGE);
  }

  const sheet = pickSheet(workbook, isCsv);
  if (sheet === null)
    throw new ImportFileError('UNREADABLE', UNREADABLE_MESSAGE);
  if (!isCsv) checkVersion(workbook);

  const header = headerTexts(sheet);
  const indexByKey = matchHeaders(header);
  const known = new Set(
    [
      ...IMPORT_COLUMNS.flatMap((c) => [c.header, ...(c.aliases ?? [])]),
      ISSUE_HEADER,
      'Issue',
    ].map(normaliseHeader),
  );
  const ignoredColumns = header.filter(
    (h) => h !== '' && !known.has(normaliseHeader(h)),
  );
  return { rows: readDataRows(sheet, indexByKey), ignoredColumns };
}

/** Employees sheet, else the first sheet whose header has the Full name column (scenarios §5). */
function pickSheet(
  workbook: ExcelJS.Workbook,
  isCsv: boolean,
): ExcelJS.Worksheet | null {
  if (isCsv) return workbook.worksheets[0] ?? null;
  const named = workbook.getWorksheet(SHEET_EMPLOYEES);
  if (named) return named;
  const fullName = normaliseHeader(IMPORT_COLUMNS[0].header);
  const withHeader = workbook.worksheets.find(
    (s) =>
      s.name !== SHEET_LISTS &&
      headerTexts(s).some((h) => normaliseHeader(h) === fullName),
  );
  return (
    withHeader ??
    workbook.worksheets.find((s) => s.name !== SHEET_LISTS) ??
    null
  );
}

/** The template version cell lives on the hidden Lists sheet (Z1). */
function checkVersion(workbook: ExcelJS.Workbook): void {
  const lists = workbook.getWorksheet(SHEET_LISTS);
  const version = lists ? cellText(lists.getCell('Z1').value) : null;
  if (version !== TEMPLATE_VERSION_TEXT) {
    throw new ImportFileError(
      'OLD_TEMPLATE',
      'You are using an old Excel template. Please download the latest one.',
    );
  }
}

function headerTexts(sheet: ExcelJS.Worksheet): string[] {
  const row = sheet.getRow(1);
  const out: string[] = [];
  for (
    let c = 1;
    c <= row.cellCount && c <= IMPORT_COLUMNS.length + 40;
    c += 1
  ) {
    out.push(cellText(row.getCell(c).value) ?? '');
  }
  return out;
}

/** Maps each catalogue key to its column index (0-based) in the file. */
function matchHeaders(header: string[]): Map<ImportColumn['key'], number> {
  const index = new Map<ImportColumn['key'], number>();
  for (const column of IMPORT_COLUMNS) {
    const names = [column.header, ...(column.aliases ?? [])].map(
      normaliseHeader,
    );
    const at = header.findIndex((h) => names.includes(normaliseHeader(h)));
    if (at >= 0) index.set(column.key, at);
    else if (column.required) {
      throw new ImportFileError(
        'MISSING_HEADER',
        `The column '${column.header.replace(/ \*$/, '')}' is missing. Please use the Excel template provided here.`,
      );
    }
  }
  return index;
}

/** Compares headers ignoring case, extra spaces, the required star and a UTF-8 BOM ("CSV UTF-8"). */
export function normaliseHeader(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\s*\*\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function readDataRows(
  sheet: ExcelJS.Worksheet,
  indexByKey: Map<ImportColumn['key'], number>,
): ParsedRow[] {
  const rows: ParsedRow[] = [];
  const rowCount = sheet.rowCount;
  for (let r = 2; r <= rowCount; r += 1) {
    const row = sheet.getRow(r);
    const values: ParsedRow['values'] = {};
    const numericColumns: ImportColumn['key'][] = [];
    for (const column of IMPORT_COLUMNS) {
      const at = indexByKey.get(column.key);
      if (at === undefined) continue;
      const raw = row.getCell(at + 1).value;
      if (
        typeof raw === 'number' &&
        column.keepAsText &&
        column.key !== 'mobile'
      ) {
        numericColumns.push(column.key);
      }
      if (isFormulaWithoutValue(raw)) {
        throw new ImportFileError(
          'FORMULA_NO_VALUE',
          `Row ${r}, ${column.header.replace(/ \*$/, '')}: This cell contains an Excel formula. Please enter the actual value instead.`,
        );
      }
      const text = cellAsText(raw, column);
      if (text.length > MAX_CELL_CHARS) {
        throw new ImportFileError(
          'CELL_TOO_LONG',
          `Row ${r}, ${column.header.replace(/ \*$/, '')}: The value is too long. Please enter no more than ${MAX_CELL_CHARS} characters.`,
        );
      }
      values[column.key] = text;
    }
    const blank = Object.values(values).every((v) => (v ?? '') === '');
    const example = (values.fullName ?? '').startsWith(EXAMPLE_MARKER);
    if (blank || example) continue;
    rows.push({ rowNumber: r, values, numericColumns });
    if (rows.length > MAX_ROWS) break; // enough to refuse; styled blank rows below are never counted
  }
  if (rows.length === 0) {
    throw new ImportFileError(
      'NO_ROWS',
      'No employee details found in this file.',
    );
  }
  if (rows.length > MAX_ROWS) {
    throw new ImportFileError(
      'TOO_MANY_ROWS',
      `This file has more than ${MAX_ROWS} employees. Please upload up to ${MAX_ROWS} employees at a time.`,
    );
  }
  return rows;
}

/** One cell → the text the validator reads. Dates normalise to DD/MM/YYYY. */
function cellAsText(raw: ExcelJS.CellValue, column: ImportColumn): string {
  if (column.kind === 'date') {
    // A 2-digit year stays as typed: the validator asks for 4 digits instead of guessing 19xx or 20xx.
    if (typeof raw === 'string' && hasTwoDigitYear(raw)) return raw.trim();
    const iso = readDateCell(raw);
    if (iso !== null) {
      const [y, m, d] = iso.split('-');
      return `${d}/${m}/${y}`;
    }
  }
  return unescapeFormula(cellText(raw) ?? '');
}

/** A formula cell Excel never calculated (no cached result): reading it as blank would hide data (plan 4 P4). */
function isFormulaWithoutValue(raw: ExcelJS.CellValue): boolean {
  if (raw === null || typeof raw !== 'object' || raw instanceof Date)
    return false;
  const v = raw as {
    formula?: unknown;
    sharedFormula?: unknown;
    result?: unknown;
  };
  return (
    (v.formula !== undefined || v.sharedFormula !== undefined) &&
    (v.result === undefined || v.result === null)
  );
}
