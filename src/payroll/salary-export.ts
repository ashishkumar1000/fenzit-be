import { monthLabel } from '../common/month-label';
import type { PayslipRow } from './dto/payroll-payslip.dto';
import { roundMoney } from './formula';
import { OFFCYCLE_DEDUCTION_PREFIX } from './offcycle-math';

/**
 * The month's salary data as one Excel workbook, for the owner's review: a
 * summary of the run, one row per saved payslip with every stored field, the
 * earning and deduction lines behind each total, the leave balances, the
 * employees the run left out and its messages. Pure sheet assembly: payslip
 * snapshot rows (and the run's own summary) in, the workbook's sheets out —
 * `salary-export.xlsx.ts` writes the bytes. Nothing is recomputed, so the
 * file always agrees with the slips the employees were given.
 */

/** The run facts the summary and note sheets read. Null when the run row is
 *  unavailable — the slips still make a complete pay file, and the summary
 *  then leaves the facts it does not know blank instead of claiming zero. */
export interface SalaryRunFacts {
  startedAt: string | null;
  finishedAt: string | null;
  employees: number | null;
  /** Slips the run stored — 0 on a month where everyone was left out. */
  payslips: number | null;
  skips: Array<{ employee: string; reason: string; detail: string }>;
  warnings: string[];
}

export type ExportCell = string | number | null;

/** One sheet in the workbook. `rows[0]` is the header row on table sheets;
 *  a Summary sheet is plain label/value rows. */
export interface ExportSheet {
  name: string;
  rows: ExportCell[][];
  /** 0-based columns formatted as money (2 dp). */
  moneyCols?: number[];
  /** 0-based columns formatted as days (up to 2 dp, no trailing zeros). */
  dayCols?: number[];
  /** Summary sheets: 0-based rows whose second cell is money. */
  moneyRows?: number[];
}

/** The divisor convention in the owner's words (the console's own copy). */
export function divisorWords(convention: string | null): string {
  if (convention === 'fixed-26') return '26 days';
  if (convention === 'fixed-30') return '30 days';
  if (convention === 'calendar') return 'Actual days in the month';
  return convention ?? '';
}

/** Why a run left an employee out, in the console's words. */
export const SKIP_LABELS: Record<string, string> = {
  missing_join_date: 'Joining Date Missing',
  not_configured: 'Salary Structure Missing',
  empty_window: 'No Salary Due',
  never_enrolled: 'Attendance Not Enrolled',
};

/** What a deduction line was, from its engine source; the raw source rides
 *  the sheet's own column so an unfamiliar head is never lost. */
export function deductionLabel(source: string): string {
  if (source === 'pf_employee') return 'Provident Fund (Employee)';
  if (source === 'pf_employer') return 'Provident Fund (Employer)';
  if (source === 'esi_employee') return 'ESI (Employee)';
  if (source === 'esi_employer') return 'ESI (Employer)';
  if (source === 'tds') return 'Tax Deducted at Source (TDS)';
  if (source.startsWith('head:')) return source.slice('head:'.length);
  if (source.startsWith('recovery:')) {
    const suffix = source.slice('recovery:'.length);
    return /^\d{4}-\d{2}$/.test(suffix)
      ? `Recovery of ${monthLabel(suffix)} advance`
      : source;
  }
  if (source.startsWith(OFFCYCLE_DEDUCTION_PREFIX)) {
    const rest = source.slice(OFFCYCLE_DEDUCTION_PREFIX.length);
    const at = rest.indexOf(':');
    return at >= 0 ? rest.slice(at + 1) : 'Extra payment recovery';
  }
  return source;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A jsonb array column, whether the driver hands it over parsed or as text. */
function records(value: unknown): Record<string, unknown>[] {
  const list = typeof value === 'string' ? safeParse(value) : value;
  return Array.isArray(list) ? list.filter(isRecord) : [];
}

/** A jsonb array of strings (a slip's or a run's warnings), same tolerance. */
function strings(value: unknown): string[] {
  const list = typeof value === 'string' ? safeParse(value) : value;
  return Array.isArray(list)
    ? list.filter((item) => typeof item === 'string')
    : [];
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A money or day cell: the DB hands these over as text, and a blank or an
 *  unparseable value is no number — never a fabricated 0. Numbers are
 *  accepted parsed; everything else (a boolean, an array, whitespace) is not
 *  money. */
function numeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

/** The slip's own wages line: the engine stores money as 2dp text. */
function slipNumber(slip: PayslipRow, key: keyof PayslipRow): number | null {
  return numeric(slip[key]);
}

/** `extras_note` carries money text only when there was a recovery or a carry. */
function extras(slip: PayslipRow): {
  recovered: number | null;
  carried: number | null;
} {
  const note = isRecord(slip.extras_note) ? slip.extras_note : {};
  return {
    recovered: numeric(note.recoveredThisMonth),
    carried: numeric(note.carriedToNextRun),
  };
}

const SLIP_HEADERS = [
  'Slip No',
  'Employee',
  'Employee Code',
  "Father's Name",
  "Mother's Name",
  'Spouse Name',
  'Designation',
  'Department',
  'PAN',
  'UAN',
  'Bank Account Number',
  'IFSC',
  'Bank Name',
  'Date of Joining',
  'Date of Issue',
  'Establishment',
  'Establishment Address',
  'Wage Period Start',
  'Wage Period End',
  'Divisor',
  'Cutoff Day (day of month)',
  'Pay Date (day of month)',
  'Payable Days',
  'LOP Days',
  'Paid Days',
  'Days Worked',
  'Gross Earnings',
  'PF (Employee)',
  'Employer PF',
  'ESI (Employee)',
  'Employer ESI',
  'ESI Wages',
  'ESI Exempt',
  'TDS',
  'Other Deductions',
  'Total Deductions',
  'Net Wages',
  'Extra Recovered This Month',
  'Carried to Next Run',
  'Warnings',
];

const SLIP_MONEY_COLS = [26, 27, 28, 29, 30, 31, 33, 34, 35, 36, 37, 38];
const SLIP_DAY_COLS = [22, 23, 24, 25];

function slipRow(slip: PayslipRow): ExportCell[] {
  const extra = extras(slip);
  return [
    slip.slip_number,
    text(slip.employee_name),
    text(slip.employee_code),
    text(slip.father_name),
    text(slip.mother_name),
    text(slip.spouse_name),
    text(slip.designation),
    text(slip.department),
    text(slip.pan),
    text(slip.uan_number),
    text(slip.bank_account_number),
    text(slip.ifsc_code),
    text(slip.bank_name),
    text(slip.date_of_joining),
    text(slip.issued_on),
    text(slip.establishment_name),
    text(slip.establishment_address),
    text(slip.wage_period_start),
    text(slip.wage_period_end),
    divisorWords(slip.divisor_convention),
    slipNumber(slip, 'cutoff_day') ?? null,
    slipNumber(slip, 'pay_date') ?? null,
    slipNumber(slip, 'payable_days') ?? null,
    slipNumber(slip, 'lop_days') ?? null,
    slipNumber(slip, 'paid_days') ?? null,
    slipNumber(slip, 'days_worked') ?? null,
    slipNumber(slip, 'gross_earnings') ?? null,
    slipNumber(slip, 'pf_employee') ?? null,
    slipNumber(slip, 'pf_employer') ?? null,
    slipNumber(slip, 'esi_employee') ?? null,
    slipNumber(slip, 'esi_employer') ?? null,
    slipNumber(slip, 'esi_wages') ?? null,
    slip.esi_exempt ? 'Yes' : 'No',
    slipNumber(slip, 'tds') ?? null,
    slipNumber(slip, 'other_deductions') ?? null,
    slipNumber(slip, 'total_deductions') ?? null,
    slipNumber(slip, 'net_wages') ?? null,
    extra.recovered ?? null,
    extra.carried ?? null,
    strings(slip.warnings).join('; '),
  ];
}

/** Sum one column across the slips — the summary totals. One unknown value
 *  makes the total unknown: a Summary must never under-report silently. */
function total(slips: PayslipRow[], key: keyof PayslipRow): number | null {
  let sum = 0;
  for (const slip of slips) {
    const value = slipNumber(slip, key);
    if (value === null) return null;
    sum += value;
  }
  return roundMoney(sum);
}

function summarySheet(
  slips: PayslipRow[],
  facts: SalaryRunFacts | null,
  month: string,
): ExportSheet {
  const rows: ExportCell[][] = [
    ['Month', monthLabel(month)],
    ['Salary slips', slips.length],
    ['Employees in the run', facts === null ? '' : (facts.employees ?? '')],
  ];
  const moneyRows: number[] = [];
  const moneyLine = (label: string, value: number | null): void => {
    moneyRows.push(rows.length);
    rows.push([label, value]);
  };
  moneyLine('Gross earnings', total(slips, 'gross_earnings'));
  moneyLine('PF (employee)', total(slips, 'pf_employee'));
  moneyLine('Employer PF', total(slips, 'pf_employer'));
  moneyLine('ESI (employee)', total(slips, 'esi_employee'));
  moneyLine('Employer ESI', total(slips, 'esi_employer'));
  moneyLine('TDS', total(slips, 'tds'));
  moneyLine('Other deductions', total(slips, 'other_deductions'));
  moneyLine('Total deductions', total(slips, 'total_deductions'));
  moneyLine('Net wages', total(slips, 'net_wages'));
  rows.push([
    'Employees not included',
    facts === null ? '' : facts.skips.length,
  ]);
  rows.push(['Messages', facts === null ? '' : facts.warnings.length]);
  rows.push(['Calculation started', facts?.startedAt ?? '']);
  rows.push(['Calculation finished', facts?.finishedAt ?? '']);
  if (facts === null) rows.push(['Run summary', 'not stored for this month']);
  return { name: 'Summary', rows, moneyRows };
}

/** The workbook's sheets, in reading order. Empty optional sheets are left
 *  out, except the two note sheets: an empty "Not Included" or "Messages"
 *  sheet is the explicit statement that nothing was left out or noted. */
export function buildSalaryExport(
  slips: PayslipRow[],
  facts: SalaryRunFacts | null,
  month: string,
): ExportSheet[] {
  const sheets: ExportSheet[] = [summarySheet(slips, facts, month)];
  sheets.push({
    name: 'Salary Slips',
    rows: [SLIP_HEADERS, ...slips.map(slipRow)],
    moneyCols: SLIP_MONEY_COLS,
    dayCols: SLIP_DAY_COLS,
  });

  const earnings: ExportCell[][] = [
    ['Slip No', 'Employee', 'Component', 'Amount'],
  ];
  const deductions: ExportCell[][] = [
    ['Slip No', 'Employee', 'Deduction', 'Amount', 'Source'],
  ];
  const balances: ExportCell[][] = [
    [
      'Slip No',
      'Employee',
      'Leave Type',
      'Accrued',
      'Availed',
      'Carried Forward',
      'Remaining',
    ],
  ];
  for (const slip of slips) {
    const employee = text(slip.employee_name);
    for (const line of records(slip.earning_lines)) {
      earnings.push([
        slip.slip_number,
        employee,
        text(line.name) || 'Earning',
        numeric(line.amount) ?? null,
      ]);
    }
    for (const line of records(slip.deduction_lines)) {
      const source = text(line.source);
      deductions.push([
        slip.slip_number,
        employee,
        deductionLabel(source),
        numeric(line.amount) ?? null,
        source,
      ]);
    }
    for (const balance of records(slip.leave_balances)) {
      balances.push([
        slip.slip_number,
        employee,
        text(balance.name) || text(balance.code),
        numeric(balance.accrued) ?? null,
        numeric(balance.availed) ?? null,
        numeric(balance.carryForward) ?? null,
        numeric(balance.remaining) ?? null,
      ]);
    }
  }
  sheets.push({ name: 'Earnings', rows: earnings, moneyCols: [3] });
  sheets.push({ name: 'Deductions', rows: deductions, moneyCols: [3] });
  if (balances.length > 1) {
    sheets.push({
      name: 'Leave Balances',
      rows: balances,
      dayCols: [3, 4, 5, 6],
    });
  }

  const notIncluded: ExportCell[][] = [['Employee', 'Reason', 'Detail']];
  for (const skip of facts?.skips ?? []) {
    notIncluded.push([
      skip.employee,
      SKIP_LABELS[skip.reason] ?? skip.reason,
      skip.detail,
    ]);
  }
  sheets.push({ name: 'Not Included', rows: notIncluded });

  const messages: ExportCell[][] = [['Message']];
  for (const warning of facts?.warnings ?? []) messages.push([warning]);
  sheets.push({ name: 'Messages', rows: messages });
  return sheets;
}

/** Read the run's stored summary into the workbook's facts shape. */
export function runFactsFrom(
  summary: unknown,
  startedAt: string | null,
  finishedAt: string | null,
): SalaryRunFacts {
  const stored = isRecord(summary) ? summary : {};
  const skips = records(stored.skips).map((skip) => ({
    employee: text(skip.employee),
    reason: text(skip.reason),
    detail: text(skip.detail),
  }));
  const warnings = strings(stored.warnings);
  return {
    startedAt,
    finishedAt,
    employees: numeric(stored.employees),
    payslips: numeric(stored.payslips),
    skips,
    warnings,
  };
}
