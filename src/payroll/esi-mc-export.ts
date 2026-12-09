import * as XLSX from 'xlsx';

/**
 * The ESIC monthly-contribution (MC) upload sheet. Pure: payslip snapshots in,
 * the six-column rows and the .xls bytes out. Layout per the ESIC portal's
 * MC template (vendor-documented; confirm against the portal's own sample
 * before the first filing): every cell Text, days a whole number rounded up,
 * IP name letters and spaces only, reason code 0 for everyone paid.
 */
export const MC_HEADERS = [
  'IP Number',
  'IP Name',
  'No of Days for which wages paid/payable during the month',
  'Total Monthly Wages',
  'Reason Code for Zero workings days(numeric only; provide 0 for all other reasons- Click on the link for reasons)',
  'Last Working Day',
] as const;

export interface McSlip {
  membershipId: string;
  employeeName: string | null;
  /** The employee's ESIC number as stored, unvalidated. */
  ipNumber: string | null;
  paidDays: number;
  /** The contribution wage the slip's ESI was computed on (₹, 2 dp). */
  esiWages: number;
  /** Marked not covered by ESI — never listed, never warned about. */
  excluded: boolean;
}

export interface McExport {
  /** One six-cell row per insured person, in the payslip order given. */
  rows: string[][];
  /** Plain-English notes: people left out, and why. */
  warnings: string[];
}

/** Unverified portal limit (plan D10) — a hint, never a split. */
export const MC_ROWS_PER_FILE_HINT = 500;

const IP_SHAPE = /^\d{10}$/;

/** Letters and spaces only, as the portal insists; diacritics folded. */
export function ipName(raw: string | null): string {
  return (raw ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** ₹ amount as plain text: no trailing ".00", no thousands separators. */
export function wagesText(rupees: number): string {
  const paise = Math.round(rupees * 100);
  const whole = Math.floor(paise / 100);
  const frac = paise % 100;
  return frac === 0
    ? String(whole)
    : `${whole}.${String(frac).padStart(2, '0')}`;
}

/** Days wages were paid or payable: fractions round up (portal rule). The
 *  tiny epsilon keeps 14.0000001-style float noise from adding a day. */
export function wholeDays(paidDays: number): number {
  return Math.max(0, Math.ceil(paidDays - 1e-9));
}

/** Names shown per warning; the rest become a count, so the header stays small. */
const NAMES_SHOWN = 10;
export const namesText = (names: string[]): string =>
  names.length <= NAMES_SHOWN
    ? names.join(', ')
    : `${names.slice(0, NAMES_SHOWN).join(', ')} and ${names.length - NAMES_SHOWN} more`;

const label = (slip: McSlip): string =>
  slip.employeeName?.trim() || `employee ${slip.membershipId.slice(0, 8)}`;

export function buildMcRows(slips: McSlip[]): McExport {
  const rows: string[][] = [];
  const badIp: string[] = [];
  const zeroDays: string[] = [];
  const noName: string[] = [];
  for (const slip of slips) {
    if (slip.excluded) continue;
    const ip = slip.ipNumber?.trim() ?? '';
    if (slip.esiWages <= 0) {
      // not insured this month — unless on the roll with an IP and no paid day
      if (IP_SHAPE.test(ip) && wholeDays(slip.paidDays) <= 0) {
        zeroDays.push(label(slip));
      }
      continue;
    }
    if (!IP_SHAPE.test(ip)) {
      badIp.push(label(slip));
      continue;
    }
    const name = ipName(slip.employeeName);
    if (!name) noName.push(ip);
    rows.push([
      ip,
      name,
      String(wholeDays(slip.paidDays)),
      wagesText(slip.esiWages),
      '0',
      '',
    ]);
  }
  const warnings: string[] = [];
  if (badIp.length) {
    warnings.push(
      `Left out — ESI number is not 10 digits: ${namesText(badIp)}`,
    );
  }
  if (zeroDays.length) {
    warnings.push(
      `Not in the file — no paid days this month. If they left or were on leave, add them by hand with the portal's reason code and last working day: ${namesText(zeroDays)}`,
    );
  }
  if (noName.length) {
    warnings.push(
      `IP name is blank (no letters in the name on file) for IP number: ${namesText(noName)}`,
    );
  }
  if (rows.length > MC_ROWS_PER_FILE_HINT) {
    warnings.push(
      `The file has ${rows.length} people. The ESIC portal may take only ${MC_ROWS_PER_FILE_HINT} rows in one upload — if it refuses the file, split it.`,
    );
  }
  return { rows, warnings };
}

/** The Excel 97-2003 (.xls) workbook the portal accepts. Every cell is Text. */
export function mcToXls(rows: string[][]): Buffer {
  const sheet = XLSX.utils.aoa_to_sheet([[...MC_HEADERS], ...rows], {
    cellDates: false,
  });
  const range = XLSX.utils.decode_range(sheet['!ref'] ?? 'A1');
  for (let r = range.s.r; r <= range.e.r; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      if (cell) {
        cell.t = 's';
        cell.v = String(cell.v ?? '');
        cell.z = '@';
      }
    }
  }
  // blank Last Working Day cells still need to exist as Text
  for (let r = 1; r <= rows.length; r++) {
    const addr = XLSX.utils.encode_cell({ r, c: 5 });
    sheet[addr] = { t: 's', v: '', z: '@' };
  }
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'MC');
  return XLSX.write(book, { type: 'buffer', bookType: 'biff8' }) as Buffer;
}
