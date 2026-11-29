import ExcelJS from 'exceljs';

/**
 * Shared spreadsheet cell readers (holiday bulk sheet and employee import).
 * One reader for text and dates, so the two imports never read a date differently.
 */

/** Trims a cell into text; null when the cell carries nothing readable. */
export function cellText(value: ExcelJS.CellValue): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return dateCellToIso(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    if ('richText' in value && Array.isArray(value.richText)) {
      return joinRichText(value.richText);
    }
    if ('text' in value && value.text !== undefined && value.text !== null) {
      // hyperlink cells
      const trimmed = String(value.text).trim();
      return trimmed === '' ? null : trimmed;
    }
    if ('result' in value) {
      // formula cells — read the cached result
      return cellText((value as { result: ExcelJS.CellValue }).result);
    }
  }
  return null;
}

function joinRichText(parts: { text?: string }[]): string | null {
  const joined = parts
    .map((part) => part.text ?? '')
    .join('')
    .trim();
  return joined === '' ? null : joined;
}

/**
 * A date cell → YYYY-MM-DD, or null when it is not a real date. ExcelJS
 * surfaces date-formatted cells as JS Dates; the serial-based conversion can
 * land on UTC midnight or local midnight depending on the producer, so read
 * whichever parts the value itself declares (a zero-UTC-time reads UTC parts,
 * anything else reads local parts).
 */
export function readDateCell(value: ExcelJS.CellValue): string | null {
  if (value instanceof Date) return dateCellToIso(value);
  const text = cellText(value);
  if (text === null) return null;

  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (iso !== null) {
    return normalizeParts(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }
  // D/M/YYYY — the day-first form India writes by hand. D-M and D/M/Y2 too.
  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(text);
  if (dmy !== null) {
    const yearRaw = Number(dmy[3]);
    const year = yearRaw < 100 ? 2000 + yearRaw : yearRaw;
    return normalizeParts(year, Number(dmy[2]), Number(dmy[1]));
  }
  // A bare Excel date serial (a number in a date column lost its format) —
  // bounded to 1950–2099 (serials 18264–73050). Floor the DAY count first:
  // a fractional serial is time-of-day, and rounding it into the ms value
  // misses UTC midnight → dateCellToIso falls back to LOCAL parts, which a
  // non-UTC server reads as a shifted date.
  const serial = /^\d{4,6}(\.\d+)?$/.test(text) ? Number(text) : null;
  if (serial !== null && serial >= 18264 && serial <= 73050) {
    return dateCellToIso(new Date(Math.floor(serial - 25569) * 86400000));
  }
  return null;
}

export function dateCellToIso(value: Date): string | null {
  const utcMidnight =
    value.getUTCHours() === 0 &&
    value.getUTCMinutes() === 0 &&
    value.getUTCSeconds() === 0;
  const year = utcMidnight ? value.getUTCFullYear() : value.getFullYear();
  const month = utcMidnight ? value.getUTCMonth() + 1 : value.getMonth() + 1;
  const day = utcMidnight ? value.getUTCDate() : value.getDate();
  return normalizeParts(year, month, day);
}

/** YYYY-MM-DD only when the parts name a REAL calendar date (no rollover). */
function normalizeParts(
  year: number,
  month: number,
  day: number,
): string | null {
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`;
}
